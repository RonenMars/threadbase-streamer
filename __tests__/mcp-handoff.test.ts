/**
 * `handoff_to_threadbase` identifies its own Claude session by walking up the
 * process tree to the first pid with a registry entry, then asks the streamer
 * to adopt it after the turn. Every refusal must reach the agent as a message
 * it can relay, and an older streamer (no route, bare 404) must not be read as
 * a refusal of ours.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/mcp";
import { StreamerHttpError } from "../src/mcp/client";
import {
  findOwnSession,
  makeHandoffTools,
  NOT_CLAUDE,
  remoteHandoffTools,
  SCHEDULED,
  TOO_OLD,
} from "../src/mcp/handoff";

const SESSION = "bbbbbbbb-1111-4222-8333-444444444444";
const KEY = "tb_unit_test_key_0123456789abcdef";

describe("findOwnSession", () => {
  it("resolves the first ancestor with a registry entry", async () => {
    const parents: Record<number, number> = { 300: 200, 200: 100, 100: 1 };
    const seen: number[] = [];
    const entry = await findOwnSession({
      startPid: 300,
      platform: "darwin",
      parentOf: async (pid) => parents[pid] ?? null,
      readEntry: async (pid) => {
        seen.push(pid);
        return pid === 200 ? { pid, sessionId: SESSION } : null;
      },
    });
    expect(entry).toEqual({ pid: 200, sessionId: SESSION });
    expect(seen).toEqual([300, 200]);
  });

  it("returns null when no ancestor has an entry", async () => {
    const entry = await findOwnSession({
      startPid: 300,
      platform: "linux",
      parentOf: async (pid) => (pid > 2 ? pid - 1 : null),
      readEntry: async () => null,
    });
    expect(entry).toBeNull();
  });

  it("returns null on Windows without reading anything", async () => {
    const readEntry = vi.fn();
    expect(await findOwnSession({ startPid: 300, platform: "win32", readEntry })).toBeNull();
    expect(readEntry).not.toHaveBeenCalled();
  });
});

describe("handoff_to_threadbase handler", () => {
  const own = { pid: 200, sessionId: SESSION };
  const tool = (find = async () => own as never) => makeHandoffTools(find)[0];
  const refuse = (status: number, code?: string) => async () => {
    throw new StreamerHttpError(status, `The streamer answered HTTP ${status}.`, code);
  };

  it("refuses a non-Claude caller without calling the streamer", async () => {
    const post = vi.fn();
    await expect(tool(async () => null).handler({}, { post } as never)).rejects.toThrow(NOT_CLAUDE);
    expect(post).not.toHaveBeenCalled();
  });

  it("posts its own pid to its own session's route and tells the agent to finish", async () => {
    const post = vi.fn(async () => ({ scheduled: true }));
    const res = await tool().handler({}, { post } as never);
    expect(post).toHaveBeenCalledWith(`/api/sessions/${SESSION}/adopt-after-turn`, { pid: 200 });
    expect(JSON.stringify(res)).toContain(SCHEDULED);
  });

  it("reads a 404 with no code as a streamer without the route", async () => {
    await expect(tool().handler({}, { post: refuse(404) } as never)).rejects.toThrow(TOO_OLD);
  });

  it.each([
    [404, "HANDOFF_NOT_DISCOVERED", /cannot see this session/],
    [409, "HANDOFF_ALREADY_MANAGED", /already managed by Threadbase/],
    [409, "HANDOFF_NO_TURN_STATE", /turn state/],
    [400, "HANDOFF_NO_PID", /session's process/],
    [400, "HANDOFF_SESSION_MISMATCH", /identity/],
    [400, "ADOPT_PROJECT_PATH_MISSING", /project directory/],
  ])("maps %i %s to its own message", async (status, code, message) => {
    const run = tool().handler({}, { post: refuse(status, code) } as never);
    await expect(run).rejects.toThrow(message);
    await expect(run).rejects.not.toThrow(TOO_OLD);
  });

  it("keeps the streamer's message for an unknown code", async () => {
    await expect(
      tool().handler({}, { post: refuse(400, "SOMETHING_NEW") } as never),
    ).rejects.toThrow(/HTTP 400.*keeps running/);
  });
});

describe("handoff_to_threadbase over /mcp", () => {
  const [tool] = remoteHandoffTools;
  const external = { id: SESSION, ownership: "external", provider: "claude-code", pid: 321 };

  /** A streamer that answers the session read with `session` and logs every call in order. */
  function fake(session: unknown, post = async (): Promise<unknown> => ({ scheduled: true })) {
    const calls: unknown[][] = [];
    const client = {
      get: async (path: string) => {
        calls.push(["GET", path]);
        if (session instanceof Error && !path.startsWith("/api/sessions?")) throw session;
        return path.startsWith("/api/sessions?") ? { sessions: [] } : session;
      },
      post: async (path: string, body: unknown) => {
        calls.push(["POST", path, body]);
        return post();
      },
    };
    return { calls, run: () => tool.handler({ sessionId: SESSION }, client as never) };
  }

  it("refreshes discovery, then asks for the named session and accepts an idle one", async () => {
    const { calls, run } = fake(external);
    const res = await run();
    expect(calls).toEqual([
      ["GET", "/api/sessions?limit=1"],
      ["GET", `/api/sessions/${SESSION}`],
      ["POST", `/api/sessions/${SESSION}/adopt-after-turn`, { pid: 321, acceptIdle: true }],
    ]);
    const body = JSON.parse((res.content[0] as { text: string }).text);
    expect(body).toMatchObject({ scheduled: true, sessionId: SESSION });
    // It is not the caller's own terminal that closes, so the stdio wording would mislead.
    expect(body.instruction).not.toBe(SCHEDULED);
  });

  it.each([
    ["managed", { ...external, ownership: "managed" }, /already managed by Threadbase/],
    ["past", { ...external, ownership: "historical" }, /not running in a terminal/],
    ["pid-less", { ...external, pid: undefined }, /not running in a terminal/],
    ["Codex", { ...external, provider: "codex" }, /Only a Claude Code session/],
    ["unknown", new StreamerHttpError(404, "The streamer answered HTTP 404."), /Session not found/],
  ])("refuses a %s session without asking for a handoff", async (_label, session, message) => {
    const { calls, run } = fake(session);
    await expect(run()).rejects.toThrow(message);
    expect(calls.filter(([method]) => method === "POST")).toEqual([]);
  });

  it("maps the streamer's refusals as the stdio tool does", async () => {
    const { run } = fake(external, async () => {
      throw new StreamerHttpError(409, "The streamer answered HTTP 409.", "HANDOFF_NO_TURN_STATE");
    });
    await expect(run()).rejects.toThrow(/turn state/);
  });

  it("says a read-only connection lacks permission, not that its key is wrong", async () => {
    const fetchFn: typeof fetch = async (_url, init) =>
      init?.method === "POST"
        ? new Response(JSON.stringify({ error: "Forbidden", code: "MISSING_CAPABILITY" }), {
            status: 403,
          })
        : new Response(JSON.stringify(external));
    const { StreamerClient } = await import("../src/mcp/client");
    const client = new StreamerClient({ baseUrl: "http://127.0.0.1:1", apiKey: KEY, fetchFn });
    const run = tool.handler({ sessionId: SESSION }, client);
    await expect(run).rejects.toThrow(/read-only/);
    await expect(run).rejects.not.toThrow(/API key/);
  });
});

it.each([401, 403])(
  "a bare %i still reads as a rejected key, without the server's text",
  async (status) => {
    const { KEY_REJECTED, StreamerClient } = await import("../src/mcp/client");
    const fetchFn: typeof fetch = async () =>
      new Response(JSON.stringify({ error: "server text" }), { status });
    const client = new StreamerClient({ baseUrl: "http://127.0.0.1:1", apiKey: KEY, fetchFn });
    await expect(client.get("/x")).rejects.toThrow(KEY_REJECTED);
  },
);

describe("handoff tool over MCP", () => {
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

  async function connect(fetchFn: typeof fetch) {
    const server = createMcpServer({ baseUrl: "http://127.0.0.1:1", apiKey: KEY, fetchFn });
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: "mcp-handoff-test", version: "0.0.0" });
    await client.connect(clientSide);
    return client;
  }

  it("is listed as destructive, not read-only, while the others stay read-only", async () => {
    const client = await connect(async () => json({}));
    const { tools } = await client.listTools();
    const handoff = tools.find((t) => t.name === "handoff_to_threadbase");
    expect(handoff?.annotations?.readOnlyHint).toBeUndefined();
    expect(handoff?.annotations?.destructiveHint).toBe(true);
    const start = tools.find((t) => t.name === "start_session");
    expect(start?.annotations?.readOnlyHint).toBe(false);
    expect(start?.annotations?.destructiveHint).toBe(true);
    expect(tools.find((t) => t.name === "streamer_info")?.annotations?.readOnlyHint).toBe(true);
  });

  it("client.post sends the key and a JSON body, and redacts the key from an error", async () => {
    let init: RequestInit | undefined;
    const fetchFn: typeof fetch = async (_url, i) => {
      init = i;
      return json({ error: `bad ${KEY}`, code: "X" }, 400);
    };
    const { StreamerClient } = await import("../src/mcp/client");
    const client = new StreamerClient({ baseUrl: "http://127.0.0.1:1", apiKey: KEY, fetchFn });
    const err = await client.post("/x", { pid: 1 }).catch((e) => e);
    expect(err).toBeInstanceOf(StreamerHttpError);
    expect(err.code).toBe("X");
    expect(err.message).not.toContain(KEY);
    expect(init?.method).toBe("POST");
    expect(init?.body).toBe('{"pid":1}');
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(headers.get("content-type")).toBe("application/json");
  });
});
