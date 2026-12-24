import { z } from "zod";
import { type StreamerClient, StreamerHttpError } from "../src/mcp/client";
import { READY_TIMEOUT_S, startSessionTools } from "../src/mcp/start-session";
import { POLL_MS } from "../src/mcp/wait-for-turn";

const tool = startSessionTools[0];
const args = {
  path: "/p/tb",
  provider: "copilot" as const,
  prompt: "do the wave",
};

function body(res: { content: Array<{ type: string; text?: string }> }) {
  return JSON.parse(res.content[0].text as string);
}

function session(over: object = {}) {
  return {
    id: "s1",
    projectPath: "/p/tb",
    status: "waiting_input",
    hasOpenPrompt: false,
    ...over,
  };
}

function fakeClient(fn: (method: string, path: string, body?: unknown) => unknown): StreamerClient {
  return {
    get: async (path: string) => fn("GET", path),
    post: async (path: string, body?: unknown) => fn("POST", path, body),
    patch: async (path: string, body?: unknown) => fn("PATCH", path, body),
  } as unknown as StreamerClient;
}

describe("start_session input", () => {
  const schema = z.object(tool.inputSchema);

  it("requires path, provider and prompt, and accepts an optional name", () => {
    expect(schema.safeParse(args).success).toBe(true);
    expect(schema.safeParse({ ...args, name: "wave-1" }).success).toBe(true);
    expect(schema.safeParse({ path: "/p", provider: "claude-code" }).success).toBe(false);
    expect(schema.safeParse({ ...args, provider: "resume" }).success).toBe(false);
  });

  it("accepts the four live providers", () => {
    for (const provider of ["claude-code", "codex-cli", "cursor", "copilot"] as const) {
      expect(schema.safeParse({ ...args, provider }).success).toBe(true);
    }
  });
});

describe("start_session handler", () => {
  afterEach(() => vi.useRealTimers());

  it("starts, then submits the prompt, and returns id, status and projectPath", async () => {
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const res = await tool.handler(
      args,
      fakeClient((method, path, body) => {
        calls.push({ method, path, body });
        if (method === "POST" && path === "/api/sessions/start") {
          return { session: session({ provider: "copilot" }) };
        }
        if (method === "POST" && path === "/api/sessions/s1/input") return { ok: true };
        if (method === "GET") return session({ status: "running" });
        return {};
      }),
    );
    expect(calls[0]).toEqual({
      method: "POST",
      path: "/api/sessions/start",
      body: { path: "/p/tb", provider: "copilot" },
    });
    expect(calls.some((c) => c.path === "/api/sessions/resume")).toBe(false);
    expect(JSON.stringify(calls[0].body)).not.toContain("additionalPaths");
    expect(calls[1]).toEqual({
      method: "POST",
      path: "/api/sessions/s1/input",
      body: { input: "do the wave" },
    });
    expect(body(res)).toEqual({ id: "s1", status: "running", projectPath: "/p/tb" });
  });

  it("waits until Copilot leaves running before sending the prompt", async () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    const p = tool.handler(
      args,
      fakeClient((method, path, body) => {
        calls.push(`${method} ${path}`);
        if (method === "POST" && path === "/api/sessions/start") {
          return { session: session({ status: "running" }) };
        }
        if (method === "GET") return session({ status: "waiting_input" });
        if (method === "POST" && path.endsWith("/input")) {
          expect(body).toEqual({ input: "do the wave" });
          return { ok: true };
        }
        return session({ status: "running" });
      }),
    );
    await vi.advanceTimersByTimeAsync(POLL_MS);
    const res = await p;
    expect(calls[0]).toBe("POST /api/sessions/start");
    expect(calls).toContain("POST /api/sessions/s1/input");
    expect(calls.indexOf("POST /api/sessions/s1/input")).toBeGreaterThan(
      calls.indexOf("GET /api/sessions/s1"),
    );
    expect(body(res).id).toBe("s1");
  });

  it("does not send the prompt into an open card", async () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    const p = expect(
      tool.handler(
        args,
        fakeClient((method, path) => {
          calls.push(`${method} ${path}`);
          if (method === "POST" && path === "/api/sessions/start") {
            return { session: session({ status: "waiting_input", hasOpenPrompt: true }) };
          }
          return session({ status: "waiting_input", hasOpenPrompt: true });
        }),
      ),
    ).rejects.toThrow(/waiting on the user/);
    await vi.advanceTimersByTimeAsync(READY_TIMEOUT_S * 1000);
    await p;
    expect(calls.some((c) => c.endsWith("/input"))).toBe(false);
  });

  it("sets the optional name after start and before input", async () => {
    const order: string[] = [];
    await tool.handler(
      { ...args, provider: "claude-code", name: "wave-1" },
      fakeClient((method, path) => {
        order.push(`${method} ${path}`);
        if (path === "/api/sessions/start") return { session: session() };
        if (path.endsWith("/name")) return { ok: true };
        if (path.endsWith("/input")) return { ok: true };
        return session({ status: "running" });
      }),
    );
    expect(order).toEqual([
      "POST /api/sessions/start",
      "PATCH /api/sessions/s1/name",
      "POST /api/sessions/s1/input",
      "GET /api/sessions/s1",
    ]);
  });

  it("polls a 202 start until the session can take input", async () => {
    vi.useFakeTimers();
    let gets = 0;
    const p = tool.handler(
      { ...args, provider: "claude-code" },
      fakeClient((method, path) => {
        if (path === "/api/sessions/start") return { id: "s1", status: "pending" };
        if (method === "GET") {
          gets++;
          return session({ status: gets === 1 ? "running" : "waiting_input" });
        }
        if (path.endsWith("/input")) return { ok: true };
        return session({ status: "running" });
      }),
    );
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(body(await p).id).toBe("s1");
    expect(gets).toBeGreaterThanOrEqual(2);
  });

  it("maps a read-only credential before anything is started", async () => {
    await expect(
      tool.handler(
        args,
        fakeClient(() => {
          throw new StreamerHttpError(403, "Forbidden", "MISSING_CAPABILITY");
        }),
      ),
    ).rejects.toThrow(/read-only/);
  });

  it("does not start when the provider CLI is missing", async () => {
    await expect(
      tool.handler(
        args,
        fakeClient(() => {
          throw new StreamerHttpError(503, "not installed", "PROVIDER_NOT_INSTALLED");
        }),
      ),
    ).rejects.toThrow(/not installed/);
  });
});
