import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { createMcpServer } from "../src/mcp";
import { StreamerHttpError } from "../src/mcp/client";
import { listProjectsTools } from "../src/mcp/list-projects";
import { listSessionsTools } from "../src/mcp/list-sessions";
import { searchConversationsTools } from "../src/mcp/search-conversations";
import {
  DEFAULT_TIMEOUT_S,
  EXTERNAL_POLL_MS,
  POLL_MS,
  waitForTurnTools,
} from "../src/mcp/wait-for-turn";

const body = (res: { content: Array<{ type: string; text?: string }> }) =>
  JSON.parse(res.content[0].text as string);
const clientOf = (get: (p: string) => unknown) => ({ get: async (p: string) => get(p) }) as never;

describe("search_conversations handler", () => {
  const tool = searchConversationsTools[0];

  it("builds the search query and maps hits, with the next offset as cursor", async () => {
    const paths: string[] = [];
    const res = await tool.handler(
      { q: "redate", provider: "codex-cli", project: "/p/x/", limit: 2, cursor: "4" },
      clientOf((p) => {
        paths.push(p);
        return {
          hasMore: true,
          offset: 4,
          conversations: [
            {
              id: "c1",
              projectPath: "/p/x",
              provider: "codex-cli",
              lastActivity: "t",
              matches: [{ snippet: "the redate rule" }],
            },
            {
              id: "c2",
              projectPath: "/p/x",
              provider: "codex-cli",
              lastActivity: "t",
              matches: [],
            },
          ],
        };
      }),
    );
    const url = new URL(`http://x${paths[0]}`);
    expect(url.pathname).toBe("/api/search");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      q: "redate",
      limit: "2",
      offset: "4",
      provider: "codex-cli",
      projectPath: "/p/x",
    });
    const out = body(res);
    expect(out.results[0]).toEqual({
      id: "c1",
      name: null,
      provider: "codex-cli",
      projectPath: "/p/x",
      lastActivityAt: "t",
      snippets: ["the redate rule"],
    });
    expect(out.nextCursor).toBe("6");
  });

  it("rejects a query longer than the server accepts", () => {
    const schema = z.object(tool.inputSchema);
    expect(schema.safeParse({ q: "a".repeat(256) }).success).toBe(true);
    expect(schema.safeParse({ q: "a".repeat(257) }).success).toBe(false);
  });

  it("returns a null cursor on the last page and rejects a bad cursor", async () => {
    const res = await tool.handler(
      { q: "x", limit: 20 },
      clientOf(() => ({ hasMore: false, offset: 0, conversations: [] })),
    );
    expect(body(res).nextCursor).toBeNull();
    await expect(
      tool.handler(
        { q: "x", limit: 20, cursor: "-1" },
        clientOf(() => ({})),
      ),
    ).rejects.toThrow("Invalid cursor.");
  });
});

describe("list_projects handler", () => {
  const tool = listProjectsTools[0];

  it("pages the summary route and maps each project", async () => {
    const paths: string[] = [];
    const res = await tool.handler(
      { limit: 1 },
      clientOf((p) => {
        paths.push(p);
        return {
          hasMore: true,
          offset: 0,
          projects: [
            {
              name: "tb",
              path: "/p/tb",
              conversationCount: 9,
              lastActivity: "t",
              liveExternalCount: 2,
            },
          ],
        };
      }),
    );
    expect(paths).toEqual(["/api/projects/summary?limit=1&offset=0"]);
    expect(body(res)).toEqual({
      projects: [
        {
          name: "tb",
          path: "/p/tb",
          conversationCount: 9,
          liveExternalSessions: 2,
          lastActivityAt: "t",
        },
      ],
      nextCursor: "1",
    });
  });
});

it("list_sessions finds a waiting External session with needsYou", async () => {
  const row = (id: string, state: string) => ({
    id,
    projectName: "tb",
    projectPath: "/p/tb",
    status: "idle",
    hasOpenPrompt: false,
    ownership: "external",
    externalTurn: { state },
  });
  const res = await listSessionsTools[0].handler(
    { needsYou: true, limit: 20 },
    clientOf(() => ({ sessions: [row("a", "waiting"), row("b", "idle")], nextCursor: null })),
  );
  expect(body(res).sessions).toMatchObject([{ id: "a", needsYou: true }]);
});

describe("wait_for_turn handler", () => {
  const tool = waitForTurnTools[0];
  const session = (over: object) => ({
    id: "s1",
    projectName: "tb",
    projectPath: "/p/tb",
    status: "running",
    hasOpenPrompt: false,
    ownership: "managed",
    ...over,
  });
  const external = (state: string | null) =>
    session({
      ownership: "external",
      status: "idle",
      externalTurn: state && { state, updatedAt: "2026-12-19T10:00:00.000Z" },
    });

  afterEach(() => vi.useRealTimers());

  it("returns at once when the session is already settled", async () => {
    let calls = 0;
    const res = await tool.handler(
      { sessionId: "s1", timeoutSeconds: 120 },
      clientOf(() => {
        calls++;
        return session({ status: "idle" });
      }),
    );
    expect(body(res).outcome).toBe("idle");
    expect(calls).toBe(1);
  });

  it("puts needs_you ahead of waiting_input", async () => {
    const res = await tool.handler(
      { sessionId: "s1", timeoutSeconds: 120 },
      clientOf(() => session({ status: "waiting_input", hasOpenPrompt: true })),
    );
    expect(body(res).outcome).toBe("needs_you");
    expect(body(res).session.needsYou).toBe(true);
  });

  it("polls a running session until its turn ends", async () => {
    vi.useFakeTimers();
    const states = ["running", "running", "waiting_input"];
    let i = 0;
    const p = tool.handler(
      { sessionId: "s1", timeoutSeconds: 120 },
      clientOf(() => session({ status: states[i++] })),
    );
    await vi.advanceTimersByTimeAsync(POLL_MS * 2);
    const res = await p;
    expect(body(res).outcome).toBe("waiting_input");
    expect(i).toBe(3);
  });

  it("answers timeout, not an error, when the turn outlasts the wait", async () => {
    vi.useFakeTimers();
    const p = tool.handler(
      { sessionId: "s1", timeoutSeconds: 3 },
      clientOf(() => session({})),
    );
    await vi.advanceTimersByTimeAsync(5000);
    const out = body(await p);
    expect(out.outcome).toBe("timeout");
    expect(out.session.status).toBe("running");
  });

  it("waits the whole timeout before answering timeout, not one poll short", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const p = tool.handler(
      { sessionId: "s1", timeoutSeconds: 1 },
      clientOf(() => {
        calls++;
        return session({});
      }),
    );
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(body(await p).outcome).toBe("timeout");
    expect(calls).toBe(2);
  });

  it.each([
    ["waiting", "needs_you", true],
    ["idle", "idle", false],
    ["shell", "unknown", false],
    ["unknown", "unknown", false],
    [null, "unknown", false],
  ])("reads an External session's own turn state: %s is %s", async (state, outcome, needsYou) => {
    const res = await tool.handler(
      { sessionId: "s1", timeoutSeconds: 120 },
      clientOf(() => external(state)),
    );
    expect(body(res).outcome).toBe(outcome);
    expect(body(res).session.needsYou).toBe(needsYou);
  });

  it("waits out a busy External session, whose status always says idle", async () => {
    vi.useFakeTimers();
    let state = "busy";
    let reads = 0;
    let done = false;
    const p = Promise.resolve(
      tool.handler(
        { sessionId: "s1", timeoutSeconds: 120 },
        clientOf((path) => {
          if (path === "/api/sessions/s1") reads++;
          return external(state);
        }),
      ),
    ).finally(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(EXTERNAL_POLL_MS - 1);
    expect(done).toBe(false);
    expect(reads).toBe(2); // one poll: before and after the discovery refresh
    state = "idle";
    await vi.advanceTimersByTimeAsync(EXTERNAL_POLL_MS);
    expect(body(await p).outcome).toBe("idle");
  });

  // Only the list route refreshes discovery, so the single-session route alone
  // would repeat whatever was true when a client last listed.
  it("refreshes discovery before trusting a session Threadbase does not own", async () => {
    let refreshed = false;
    const res = await tool.handler(
      { sessionId: "s1", timeoutSeconds: 120 },
      clientOf((path) => {
        if (path.startsWith("/api/sessions?")) {
          refreshed = true;
          return { sessions: [], nextCursor: null };
        }
        return external(refreshed ? "waiting" : "idle");
      }),
    );
    expect(body(res).outcome).toBe("needs_you");
  });

  it("does not pay for discovery on a session Threadbase owns", async () => {
    const paths: string[] = [];
    await tool.handler(
      { sessionId: "s1", timeoutSeconds: 120 },
      clientOf((path) => {
        paths.push(path);
        return session({ status: "waiting_input" });
      }),
    );
    expect(paths).toEqual(["/api/sessions/s1"]);
  });

  it("answers idle when the process is gone and only the conversation is left", async () => {
    const res = await tool.handler(
      { sessionId: "s1", timeoutSeconds: 120 },
      clientOf(() => session({ ownership: "historical", status: "on_hold" })),
    );
    expect(body(res).outcome).toBe("idle");
  });

  it("stops polling when the client cancels", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const ctl = new AbortController();
    const p = tool.handler(
      { sessionId: "s1", timeoutSeconds: 120 },
      clientOf(() => {
        calls++;
        return session({});
      }),
      ctl.signal,
    );
    const settled = expect(p).rejects.toThrow("Cancelled.");
    await vi.advanceTimersByTimeAsync(POLL_MS);
    ctl.abort();
    await settled;
    await vi.advanceTimersByTimeAsync(POLL_MS * 5);
    expect(calls).toBe(2);
  });

  it("stops at once when the call was cancelled before the wait began", async () => {
    let calls = 0;
    const ctl = new AbortController();
    ctl.abort();
    await expect(
      tool.handler(
        { sessionId: "s1", timeoutSeconds: 120 },
        clientOf(() => {
          calls++;
          return session({});
        }),
        ctl.signal,
      ),
    ).rejects.toThrow("Cancelled.");
    expect(calls).toBe(1);
  });

  it("defaults to a wait that fits under a 60 s client timeout", () => {
    const parsed = z.object(tool.inputSchema).parse({ sessionId: "s1" });
    expect(parsed.timeoutSeconds).toBe(DEFAULT_TIMEOUT_S);
    expect(DEFAULT_TIMEOUT_S).toBeLessThan(60);
  });

  it("fails at once on an unknown id", async () => {
    await expect(
      tool.handler(
        { sessionId: "nope", timeoutSeconds: 120 },
        clientOf(() => {
          throw new StreamerHttpError(404, "x");
        }),
      ),
    ).rejects.toThrow("Session not found.");
  });
});

describe("wait_for_turn through the MCP server", () => {
  afterEach(() => vi.useRealTimers());

  it("stops polling the streamer when the MCP client cancels the call", async () => {
    vi.useFakeTimers();
    let fetches = 0;
    const fetchFn = (async () => {
      fetches++;
      return new Response(
        JSON.stringify({
          id: "s1",
          projectName: "tb",
          projectPath: "/p/tb",
          status: "running",
          ownership: "managed",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;
    const server = createMcpServer({ baseUrl: "http://127.0.0.1:1", apiKey: "tb_k", fetchFn });
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: "cancel-test", version: "0.0.0" });
    await client.connect(clientSide);

    const ctl = new AbortController();
    const call = client.callTool(
      { name: "wait_for_turn", arguments: { sessionId: "s1", timeoutSeconds: 120 } },
      undefined,
      { signal: ctl.signal },
    );
    const settled = expect(call).rejects.toBeDefined();
    await vi.advanceTimersByTimeAsync(POLL_MS / 2);
    expect(fetches).toBe(1);
    ctl.abort();
    await settled;
    await vi.advanceTimersByTimeAsync(POLL_MS * 5);
    expect(fetches).toBe(1);
  });
});
