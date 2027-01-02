import { Command } from "commander";
import { once } from "events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { vi } from "vitest";
import WebSocket from "ws";
import { registerDesktopCommand } from "../cli/desktop";
import { resolveAllowedOrigins } from "../src/api/middleware/cors.middleware";
import { loadApiKey, loadOrCreateApiKey, setApiKey } from "../src/auth";
import { StreamerServer } from "../src/server";

// Ask the kernel for an ephemeral port at bind time. Probing for a free port up
// front and releasing it is a TOCTOU race: another server can take it between
// the probe's close() and our listen(), producing a flaky EADDRINUSE under
// full-suite load. Pass 0 to listen() and read the real port back off
// `server.port`. Same idiom as server.test.ts.
const EPHEMERAL_PORT = 0;
async function getRandomPort(): Promise<number> {
  return EPHEMERAL_PORT;
}

describe("resolveAllowedOrigins", () => {
  it("allows only the packaged desktop origin when enabled alone", () => {
    expect(resolveAllowedOrigins(undefined)).toBeNull();
    expect(resolveAllowedOrigins(undefined, true)).toEqual(new Set(["tauri://localhost"]));
    expect(resolveAllowedOrigins(undefined, false)).toBeNull();
  });

  it("respects an explicit CORS opt-out", () => {
    for (const v of ["", "  ", "0", "false", "no", "off", "FALSE"]) {
      expect(resolveAllowedOrigins(v)).toBeNull();
      expect(resolveAllowedOrigins(v, true)).toBeNull();
    }
  });

  it("enables the localhost dev defaults for on/off tokens", () => {
    for (const v of ["1", "true", "yes", "on", "TRUE"]) {
      const origins = resolveAllowedOrigins(v);
      expect(origins?.has("http://localhost:8081")).toBe(true);
      expect(origins?.has("https://app.example.com")).toBe(false);
    }
  });

  it("adds explicit origins on top of the dev defaults", () => {
    const origins = resolveAllowedOrigins("https://app.example.com, https://admin.example.com");
    expect(origins?.has("http://localhost:8081")).toBe(true);
    expect(origins?.has("https://app.example.com")).toBe(true);
    expect(origins?.has("https://admin.example.com")).toBe(true);
    expect(origins?.has("tauri://localhost")).toBe(false);
  });

  it("honors an existing manual desktop entry until explicitly disabled", () => {
    const list = "https://app.example.com,tauri://localhost";
    expect(resolveAllowedOrigins(list)?.has("tauri://localhost")).toBe(true);
    expect(resolveAllowedOrigins(list, false)?.has("tauri://localhost")).toBe(false);
  });
});

describe("browser_cors in server.yaml", () => {
  const API_KEY = "tb_yaml_cors_test_key_00000000";
  let originalConfigDir: string | undefined;
  let originalCorsEnv: string | undefined;
  let configDir: string;

  beforeEach(() => {
    originalConfigDir = process.env.THREADBASE_CONFIG_DIR;
    originalCorsEnv = process.env.THREADBASE_ALLOW_BROWSER_CORS;
    delete process.env.THREADBASE_ALLOW_BROWSER_CORS;
    configDir = mkdtempSync(join(tmpdir(), "tb-yaml-cors-"));
    process.env.THREADBASE_CONFIG_DIR = configDir;
  });

  afterEach(() => {
    if (originalConfigDir === undefined) delete process.env.THREADBASE_CONFIG_DIR;
    else process.env.THREADBASE_CONFIG_DIR = originalConfigDir;
    if (originalCorsEnv === undefined) delete process.env.THREADBASE_ALLOW_BROWSER_CORS;
    else process.env.THREADBASE_ALLOW_BROWSER_CORS = originalCorsEnv;
  });

  async function withServer(check: (url: string) => Promise<void>, localNoAuth = false) {
    const server = new StreamerServer({
      port: EPHEMERAL_PORT,
      apiKey: API_KEY,
      localNoAuth,
      disableDb: true,
      cacheDir: join(configDir, "cache"),
    });
    await server.listen(EPHEMERAL_PORT);
    try {
      await check(`http://127.0.0.1:${server.port}`);
    } finally {
      await server.close();
    }
  }

  function preflight(url: string, origin = "tauri://localhost") {
    return fetch(`${url}/api/pair/exchange`, {
      method: "OPTIONS",
      headers: { Origin: origin, "Access-Control-Request-Method": "POST" },
    });
  }

  async function desktop(action: string) {
    const cli = new Command();
    registerDesktopCommand(cli);
    await cli.parseAsync(["desktop", action], { from: "user" });
  }

  it("allows desktop pairing on fresh setup without enabling unrelated origins", async () => {
    loadOrCreateApiKey();
    expect(readFileSync(join(configDir, "server.yaml"), "utf8")).toContain("desktop_cors: true");
    await withServer(async (url) => {
      const res = await preflight(url);
      expect(res.status).toBe(204);
      expect(res.headers.get("access-control-allow-origin")).toBe("tauri://localhost");
      for (const origin of ["http://localhost:8081", "tauri://localhost.evil.example", "null"]) {
        expect((await preflight(url, origin)).status).toBe(403);
      }
      const headers = { Origin: "tauri://localhost", Authorization: `Bearer ${API_KEY}` };
      expect((await fetch(`${url}/api/info`, { headers })).status).toBe(200);
      const socket = new WebSocket(`${url.replace("http:", "ws:")}/ws?key=${API_KEY}`, {
        origin: "tauri://localhost",
      });
      try {
        await once(socket, "open");
      } finally {
        socket.terminate();
      }
    });
  });

  it.each([false, true])(
    "requires credentials from desktop even with localNoAuth=%s",
    async (localNoAuth) => {
      setApiKey(API_KEY);
      await withServer(async (url) => {
        for (const path of ["/api/info", "/api/logs/meta"]) {
          const res = await fetch(url + path, { headers: { Origin: "tauri://localhost" } });
          expect(res.status).toBe(401);
          expect(res.headers.get("access-control-allow-origin")).toBe("tauri://localhost");
        }
      }, localNoAuth);
    },
  );

  it("keeps status read-only and respects disable before the first serve", async () => {
    const yaml = join(configDir, "server.yaml");
    await desktop("status");
    expect(existsSync(yaml)).toBe(false);
    await desktop("disable");
    loadOrCreateApiKey();
    expect(readFileSync(yaml, "utf8")).toMatch(/^desktop_cors: false\napi_key: tb_\w+\n$/);
  });

  it("leaves partial configurations alone and updates a blank setting without consuming the key", async () => {
    const yaml = join(configDir, "server.yaml");
    writeFileSync(yaml, "desktop_cors:\n");
    setApiKey(API_KEY);
    await desktop("enable");
    expect(readFileSync(yaml, "utf8")).toBe(`desktop_cors: true\napi_key: ${API_KEY}\n`);
  });

  it("requires opt-in on upgrade and persists toggles without rewriting web origins", async () => {
    const yaml = join(configDir, "server.yaml");
    const original = `api_key: ${API_KEY}\nbrowser_cors: https://web.example.com,https://admin.example.com\n`;
    writeFileSync(yaml, original);
    expect(loadOrCreateApiKey()).toBe(API_KEY);
    setApiKey(API_KEY);
    expect(readFileSync(yaml, "utf8")).toBe(original);
    await withServer(async (url) => {
      expect((await preflight(url)).status).toBe(403);
    });
    for (const action of ["enable", "disable", "disable", "enable"]) {
      await desktop(action);
      expect(readFileSync(yaml, "utf8")).toBe(`${original}desktop_cors: ${action === "enable"}\n`);
      await withServer(async (url) => {
        expect((await preflight(url)).status).toBe(action === "enable" ? 204 : 403);
        expect((await preflight(url, "https://web.example.com")).status).toBe(204);
      });
    }
  });

  it("keeps the environment's explicit CORS opt-out above the desktop setting", async () => {
    writeFileSync(join(configDir, "server.yaml"), "desktop_cors: true\nbrowser_cors: true\n");
    process.env.THREADBASE_ALLOW_BROWSER_CORS = "off";
    await withServer(async (url) => {
      expect((await preflight(url)).status).toBe(403);
    });
  });

  it("does not read the new desktop setting as a blank browser_cors value", async () => {
    writeFileSync(join(configDir, "server.yaml"), "browser_cors:\n");
    await desktop("enable");
    await withServer(async (url) => {
      expect((await preflight(url)).status).toBe(403);
      expect((await preflight(url, "http://localhost:8081")).status).toBe(403);
    });
  });

  it("never takes the appended desktop setting as a missing API key", async () => {
    writeFileSync(join(configDir, "server.yaml"), "api_key:\n");
    await desktop("enable");
    expect(loadApiKey()).toBeUndefined();
    expect(loadOrCreateApiKey()).toMatch(/^tb_[a-f0-9]{32}$/);
    expect(readFileSync(join(configDir, "server.yaml"), "utf8")).toContain("desktop_cors: true");
  });

  it("survives a redeploy: a browser_cors: yaml value enables CORS with no env var set", async () => {
    writeFileSync(join(configDir, "server.yaml"), `api_key: ${API_KEY}\nbrowser_cors: true\n`);
    const port = await getRandomPort();
    const server = new StreamerServer({
      port,
      apiKey: API_KEY,
      localNoAuth: false,
      verbose: false,
      disableDb: true,
      cacheDir: mkdtempSync(join(tmpdir(), "tb-yaml-cors-cache-")),
      scanProfiles: [],
    });
    await server.listen(port);
    try {
      const res = await fetch(`http://localhost:${server.port}/api/info`, {
        headers: { Authorization: `Bearer ${API_KEY}`, Origin: "http://localhost:8081" },
      });
      expect(res.headers.get("access-control-allow-origin")).toBe("http://localhost:8081");
    } finally {
      await server.close();
    }
  });

  it("THREADBASE_ALLOW_BROWSER_CORS overrides a browser_cors: yaml value", async () => {
    writeFileSync(join(configDir, "server.yaml"), `api_key: ${API_KEY}\nbrowser_cors: false\n`);
    process.env.THREADBASE_ALLOW_BROWSER_CORS = "true";
    const port = await getRandomPort();
    const server = new StreamerServer({
      port,
      apiKey: API_KEY,
      localNoAuth: false,
      verbose: false,
      disableDb: true,
      cacheDir: mkdtempSync(join(tmpdir(), "tb-yaml-cors-cache-")),
      scanProfiles: [],
    });
    await server.listen(port);
    try {
      const res = await fetch(`http://localhost:${server.port}/api/info`, {
        headers: { Authorization: `Bearer ${API_KEY}`, Origin: "http://localhost:8081" },
      });
      expect(res.headers.get("access-control-allow-origin")).toBe("http://localhost:8081");
    } finally {
      await server.close();
    }
  });
});

describe("browser clients (Expo web)", () => {
  const API_KEY = "tb_browser_cors_test_key_000000";
  const ORIGIN = "https://app.example.com";
  let originalCorsEnv: string | undefined;
  let server: StreamerServer;
  let ws: WebSocket | undefined;

  beforeEach(async () => {
    originalCorsEnv = process.env.THREADBASE_ALLOW_BROWSER_CORS;
    process.env.THREADBASE_ALLOW_BROWSER_CORS = ORIGIN;
    server = new StreamerServer({
      port: EPHEMERAL_PORT,
      apiKey: API_KEY,
      localNoAuth: false,
      verbose: false,
      disableDb: true,
      cacheDir: mkdtempSync(join(tmpdir(), "tb-browser-cors-cache-")),
      scanProfiles: [],
    });
    await server.listen(EPHEMERAL_PORT);
  });

  afterEach(async () => {
    ws?.terminate();
    ws = undefined;
    await server.close();
    if (originalCorsEnv === undefined) delete process.env.THREADBASE_ALLOW_BROWSER_CORS;
    else process.env.THREADBASE_ALLOW_BROWSER_CORS = originalCorsEnv;
  });

  // tb-mobile sends X-Client-Id on every REST call. A preflight that omits it
  // makes the browser cancel the request as "Failed to fetch".
  it("allows the X-Client-Id request header in a preflight", async () => {
    const res = await fetch(`http://localhost:${server.port}/api/conversations`, {
      method: "OPTIONS",
      headers: {
        Origin: ORIGIN,
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "authorization,content-type,x-client-id",
      },
    });
    expect(res.status).toBe(204);
    const allowed = (res.headers.get("access-control-allow-headers") ?? "").toLowerCase();
    expect(allowed).toContain("x-client-id");
  });

  // A sealed REST request sends the envelope headers instead of Authorization,
  // and the client refuses a response whose marker or bodiless record it cannot
  // read. Literal names: they are the wire contract tb-mobile sends.
  it("allows the sealed REST headers and methods, and exposes the sealed response headers", async () => {
    for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE", "QUERY"]) {
      const res = await fetch(`http://localhost:${server.port}/api/conversations`, {
        method: "OPTIONS",
        headers: {
          Origin: ORIGIN,
          "Access-Control-Request-Method": method,
          "Access-Control-Request-Headers":
            "content-type,if-none-match,x-client-id,x-tb-ctx,x-tb-e2ee,x-tb-env,x-tb-seq",
        },
      });
      expect(res.status).toBe(204);
      const methods = (res.headers.get("access-control-allow-methods") ?? "").split(/,\s*/);
      expect(methods).toContain(method);
      const allowed = (res.headers.get("access-control-allow-headers") ?? "")
        .toLowerCase()
        .split(/,\s*/);
      for (const h of ["x-tb-e2ee", "x-tb-ctx", "x-tb-seq", "x-tb-env", "x-client-id"]) {
        expect(allowed).toContain(h);
      }
      const exposed = (res.headers.get("access-control-expose-headers") ?? "")
        .toLowerCase()
        .split(/,\s*/);
      expect(exposed).toEqual(expect.arrayContaining(["x-tb-e2ee", "x-tb-env", "etag"]));
    }
  });

  // Browsers always send Origin on a WebSocket upgrade. @hono/node-ws runs the
  // upgrade through the app with no Node response object, so the CORS branch for
  // an allowed origin must not assume one exists.
  it("upgrades a WebSocket that carries an allowed Origin", async () => {
    const socket = new WebSocket(`ws://localhost:${server.port}/ws?key=${API_KEY}`, {
      origin: ORIGIN,
    });
    ws = socket;
    const outcome = await new Promise<string>((resolve) => {
      socket.on("open", () => resolve("open"));
      socket.on("unexpected-response", (_req, res) => resolve(`http ${res.statusCode}`));
      socket.on("error", (err) => resolve(`error ${err.message}`));
    });
    expect(outcome).toBe("open");
  });
});

// The route writes its own headers, so it can replace what the CORS middleware
// exposed. A browser then cannot see that a reply is sealed and refuses it.
describe("browser clients: conversation detail", () => {
  const API_KEY = "tb_browser_cors_test_key_000000";
  const ORIGIN = "https://app.example.com";
  const ID = "0f9a6b1e-3c2d-4e5f-8a7b-9c0d1e2f3a4b";
  const EXPOSED = ["ETag", "Accept-Query", "x-tb-e2ee", "x-tb-env"];
  let originalCorsEnv: string | undefined;
  let server: StreamerServer;

  beforeEach(async () => {
    originalCorsEnv = process.env.THREADBASE_ALLOW_BROWSER_CORS;
    process.env.THREADBASE_ALLOW_BROWSER_CORS = ORIGIN;
    const configDir = mkdtempSync(join(tmpdir(), "tb-cors-conversation-"));
    const project = join(configDir, "projects", "-tmp-cors");
    mkdirSync(project, { recursive: true });
    writeFileSync(
      join(project, `${ID}.jsonl`),
      `${JSON.stringify({
        type: "user",
        uuid: "u1",
        sessionId: ID,
        cwd: "/tmp/cors",
        timestamp: "2026-12-01T10:00:00.000Z",
        message: { role: "user", content: "hello" },
      })}\n`,
    );
    server = new StreamerServer({
      port: EPHEMERAL_PORT,
      apiKey: API_KEY,
      localNoAuth: false,
      verbose: false,
      disableDb: true,
      cacheDir: mkdtempSync(join(tmpdir(), "tb-cors-conversation-cache-")),
      scanProfiles: [{ id: "test", label: "Test", configDir, enabled: true, emoji: "T" }],
      codexRoots: [],
      scannerPersistent: false,
    });
    await server.listen(EPHEMERAL_PORT);
  });

  afterEach(async () => {
    await server.close();
    if (originalCorsEnv === undefined) delete process.env.THREADBASE_ALLOW_BROWSER_CORS;
    else process.env.THREADBASE_ALLOW_BROWSER_CORS = originalCorsEnv;
  });

  it("keeps the sealed-response headers exposed on the 200 and the 304", async () => {
    const get = (extra: Record<string, string> = {}) =>
      fetch(`http://localhost:${server.port}/api/conversations/${ID}?msg_limit=80`, {
        headers: { Authorization: `Bearer ${API_KEY}`, Origin: ORIGIN, ...extra },
      });
    const exposed = (res: Response) =>
      res.headers.get("access-control-expose-headers")?.split(", ");

    // 503 until the first scan has finished.
    await vi.waitFor(async () => expect((await get()).status).toBe(200), { timeout: 15_000 });
    const full = await get();
    expect(exposed(full)).toEqual(EXPOSED);

    const revalidated = await get({ "If-None-Match": full.headers.get("etag") as string });
    expect(revalidated.status).toBe(304);
    expect(exposed(revalidated)).toEqual(EXPOSED);
  });
});
