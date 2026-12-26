import { mkdtempSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StreamerServer } from "../src/server";

const { logged } = vi.hoisted(() => ({ logged: [] as string[] }));

vi.mock("../src/logger", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/logger")>();
  return {
    ...real,
    getLogger: (...args: Parameters<typeof real.getLogger>) => {
      const logger = real.getLogger(...args);
      const warn = logger.warn.bind(logger);
      logger.warn = (...call: Parameters<typeof warn>) => {
        logged.push(JSON.stringify(call));
        warn(...call);
      };
      return logger;
    },
  };
});

// Stands in for anything client-controlled that must stay out of the log.
const SECRET = "secretmarker";

const UPGRADE = [
  "Upgrade: websocket",
  "Connection: Upgrade",
  "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
  "Sec-WebSocket-Version: 13",
];

const request = (line: string, headers: string[]) =>
  `${line} HTTP/1.1\r\n${headers.join("\r\n")}\r\n\r\n`;

describe("a request that cannot be turned into a URL", () => {
  let server: StreamerServer;
  let cacheDir: string;
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);

  beforeEach(async () => {
    logged.length = 0;
    unhandled.length = 0;
    process.on("unhandledRejection", onUnhandled);
    cacheDir = mkdtempSync(join(tmpdir(), "request-entry-"));
    server = new StreamerServer({
      port: 0,
      apiKey: "tb_test_key_for_integration_tests",
      localNoAuth: false,
      verbose: false,
      disableDb: true,
      cacheDir,
      scanProfiles: [],
      codexRoots: [],
      cursorRoots: [],
      scannerPersistent: false,
    });
    await server.listen(0);
  });

  afterEach(async () => {
    process.off("unhandledRejection", onUnhandled);
    await server.close();
    rmSync(cacheDir, { recursive: true, force: true });
  });

  /** The status line of the reply, or "" when the server never answers. */
  const send = (raw: string) =>
    new Promise<string>((resolve) => {
      let reply = "";
      const socket = createConnection({ port: server.port, host: "127.0.0.1" }, () =>
        socket.write(raw),
      );
      const done = () => {
        clearTimeout(timer);
        socket.destroy();
        resolve(reply.split("\r\n")[0] ?? "");
      };
      const timer = setTimeout(done, 1000);
      socket.on("data", (chunk) => {
        reply += chunk;
        if (reply.includes("\r\n")) done();
      });
      socket.on("close", done);
      socket.on("error", done);
    });

  const expectStillServing = async () => {
    expect((await fetch(`http://127.0.0.1:${server.port}/healthz`)).status).toBe(200);
  };

  it.each([
    ["an unsupported method", request("TRACE /", ["Host: localhost"])],
    ["a space in Host", request(`GET /healthz?key=${SECRET}`, [`Host: ${SECRET} x`])],
    ["an unclosed bracket in Host", request("GET /healthz", ["Host: ["])],
    ["credentials in Host", request("GET /healthz", [`Host: ${SECRET}@example.com`])],
    ["an out-of-range port in Host", request("GET /healthz", ["Host: example.com:999999"])],
    ["a bare percent in Host", request("GET /healthz", ["Host: %"])],
  ])("answers 400 to %s and keeps serving", async (_name, raw) => {
    expect(await send(raw)).toBe("HTTP/1.1 400 Bad Request");
    expect(unhandled).toEqual([]);
    const rejected = logged.filter((entry) => entry.includes("request_rejected"));
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).not.toContain(SECRET);
    await expectStillServing();
  });

  // @hono/node-ws guards the upgrade URL itself (1.3.2+); this pins that it still does.
  it.each([
    [
      "an upgrade for an unclosed bracket",
      request(`GET //[?key=${SECRET}`, ["Host: localhost", ...UPGRADE]),
    ],
    [
      "an upgrade for an absolute bad URL",
      request("GET http://[", ["Host: localhost", ...UPGRADE]),
    ],
    ["an upgrade for an empty authority", request("GET //", ["Host: localhost", ...UPGRADE])],
  ])("refuses %s and keeps serving", async (_name, raw) => {
    expect(await send(raw)).toMatch(/^HTTP\/1\.1 4\d\d /);
    expect(unhandled).toEqual([]);
    await expectStillServing();
  });

  it("answers 500 when the failure comes after the request was built", async () => {
    const app = (server as unknown as { honoApp: { fetch: () => Promise<Response> } }).honoApp;
    const spy = vi.spyOn(app, "fetch").mockRejectedValueOnce(new Error(SECRET));
    expect(await send(request("GET /healthz", ["Host: localhost"]))).toBe(
      "HTTP/1.1 500 Internal Server Error",
    );
    spy.mockRestore();
    expect(unhandled).toEqual([]);
    expect(logged.join()).toContain("request_failed");
    await expectStillServing();
  });

  it("drops the connection when the reply had already started", async () => {
    const app = (server as unknown as { honoApp: { fetch: unknown } }).honoApp;
    const spy = vi
      .spyOn(app as { fetch: (...args: any[]) => Promise<Response> }, "fetch")
      .mockImplementationOnce(async (_req, env) => {
        env.outgoing.writeHead(200);
        env.outgoing.write("partial");
        throw new Error("boom");
      });
    const closed = await new Promise<boolean>((resolve) => {
      const socket = createConnection({ port: server.port, host: "127.0.0.1" }, () =>
        socket.write(request("GET /healthz", ["Host: localhost"])),
      );
      socket.on("data", () => {});
      socket.on("close", () => resolve(true));
      setTimeout(() => {
        resolve(false);
        socket.destroy();
      }, 1000);
    });
    spy.mockRestore();
    expect(closed).toBe(true);
    expect(unhandled).toEqual([]);
    await expectStillServing();
  });
});
