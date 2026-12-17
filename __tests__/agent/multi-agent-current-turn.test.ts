// #1409: a multi-agent session reports its turn lock as `currentTurnId`, so a
// client that joins mid-turn can tell a turn is in flight (including while a
// sign-off card holds the status at waiting_input). Only Temporal is faked.
import crypto from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("../../src/agent/agent-client", () => ({
  createAgentClient: () => ({
    startSession: async () => "wf",
    sendUserInput: async () => undefined,
    sendGateAnswer: async () => undefined,
    endSession: async () => undefined,
    getSessionStage: async () => "done",
  }),
}));
vi.mock("../../src/process-discovery", () => ({
  discoverClaudeProcesses: vi.fn().mockReturnValue([]),
}));

import { StreamerServer } from "../../src/server";
import { SessionStore } from "../../src/session-store";

const API_KEY = "tb_test_key_agent_current_turn";
const SECRET = "current-turn-secret";

describe("multi-agent currentTurnId", () => {
  let server: StreamerServer;
  let baseUrl: string;
  let tmpBase: string;

  const api = async (path: string, body?: object) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method: body ? "POST" : "GET",
      headers: { Authorization: `Bearer ${API_KEY}`, "content-type": "application/json" },
      ...(body && { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: (await res.json()) as any };
  };

  let seq = 0;
  const progress = async (sessionId: string, turnId: string, fields: object) => {
    const timestamp = Math.floor(Date.now() / 1000);
    const raw = JSON.stringify({
      sessionId,
      turnId,
      eventId: `evt_${++seq}`,
      seq,
      timestamp,
      ...fields,
    });
    const res = await fetch(`${baseUrl}/internal/sessions/${sessionId}/progress`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-timestamp": String(timestamp),
        "x-progress-signature": crypto
          .createHmac("sha256", SECRET)
          .update(`${timestamp}.${raw}`)
          .digest("hex"),
      },
      body: raw,
    });
    expect(res.status).toBe(200);
  };

  /** currentTurnId as GET /api/sessions/:id and GET /api/sessions report it. */
  const turnOf = async (id: string) => {
    const one = (await api(`/api/sessions/${id}`)).body;
    const listed = (await api("/api/sessions?limit=200")).body.sessions.find(
      (s: { id: string }) => s.id === id,
    );
    expect(one).toHaveProperty("currentTurnId");
    expect(listed).toHaveProperty("currentTurnId");
    expect(listed.currentTurnId).toBe(one.currentTurnId);
    return { turn: one.currentTurnId as string | null, status: one.status as string };
  };

  /** Every session_update for `id` broadcast while `fn` runs, plus the transcript at that moment. */
  const updatesDuring = async (id: string, fn: () => Promise<unknown>) => {
    const hub = (server as any).wsHub;
    const seen: { turn: unknown; status: string; transcript: string }[] = [];
    const file = join(tmpBase, "conversations", `${id}.jsonl`);
    const spy = vi.spyOn(hub, "broadcast").mockImplementation((...args: unknown[]) => {
      const msg = args[0] as { type: string; session?: { id: string } & Record<string, unknown> };
      if (msg.type === "session_update" && msg.session?.id === id) {
        seen.push({
          turn: "currentTurnId" in msg.session ? msg.session.currentTurnId : "absent",
          status: msg.session.status as string,
          transcript: existsSync(file) ? readFileSync(file, "utf8") : "",
        });
      }
    });
    try {
      await fn();
    } finally {
      spy.mockRestore();
    }
    return seen;
  };

  beforeAll(async () => {
    tmpBase = mkdtempSync(join(tmpdir(), "threadbase-agent-current-turn-"));
    mkdirSync(join(tmpBase, "projects"), { recursive: true });
    vi.stubEnv("MULTI_AGENT_FLOW", "true");
    vi.stubEnv("PROGRESS_HMAC_SECRET", SECRET);
    vi.stubEnv("THREADBASE_CONVERSATIONS_DIR", join(tmpBase, "conversations"));
    server = new StreamerServer({
      port: 0,
      apiKey: API_KEY,
      localNoAuth: false,
      verbose: false,
      cacheDir: join(tmpBase, "cache"),
      scanProfiles: [{ id: "test", label: "Test", configDir: tmpBase, enabled: true, emoji: "🧪" }],
    });
    (server as any).checkSessionStartRateLimit = () => true;
    await server.listen(0, { awaitReady: true });
    baseUrl = `http://localhost:${server.port}`;
  });

  afterAll(async () => {
    await server.close();
    vi.unstubAllEnvs();
    rmSync(tmpBase, { recursive: true, force: true });
  });

  it("follows the turn lock through input, a sign-off gate and done", async () => {
    const started = await api("/api/sessions/start", { flow: "default" });
    expect(started.status).toBe(200);
    const id: string = started.body.sessionId ?? started.body.id;
    expect(await turnOf(id)).toEqual({ turn: null, status: expect.any(String) });

    let input: Awaited<ReturnType<typeof api>> | undefined;
    const taken = await updatesDuring(id, async () => {
      input = await api(`/api/sessions/${id}/input`, { text: "question" });
    });
    // The 202 body is unchanged.
    expect(input?.status).toBe(202);
    const turnId: string = input?.body.turnId;
    expect(input?.body).toEqual({ turnId, status: "queued" });
    expect(taken).toEqual([expect.objectContaining({ turn: turnId, status: "running" })]);
    expect(await turnOf(id)).toEqual({ turn: turnId, status: "running" });

    // The sign-off card sets waiting_input while the lock is still held.
    await progress(id, turnId, {
      type: "gate_open",
      stage: "sign-off",
      payload: { gateId: "gate_1", prompt: "Release?", options: ["Approve", "Stop"] },
    });
    expect(await turnOf(id)).toEqual({ turn: turnId, status: "waiting_input" });
    await progress(id, turnId, {
      type: "gate_closed",
      stage: "sign-off",
      payload: { gateId: "gate_1", optionIndex: 0, timedOut: false },
    });
    expect(await turnOf(id)).toEqual({ turn: turnId, status: "running" });

    const released = await updatesDuring(id, () =>
      progress(id, turnId, {
        type: "agent_output",
        stage: "done",
        payload: { content: "the answer" },
      }),
    );
    expect(released).toEqual([expect.objectContaining({ turn: null, status: "waiting_input" })]);
    // A client refetching history on that frame finds the answer already written.
    expect(released[0]?.transcript).toContain("the answer");
    expect(await turnOf(id)).toEqual({ turn: null, status: "waiting_input" });
  });

  it("reports null after a terminal_failure and after the session is stopped", async () => {
    const started = await api("/api/sessions/start", { flow: "default" });
    expect(started.status).toBe(200);
    const id: string = started.body.sessionId ?? started.body.id;

    const first = await api(`/api/sessions/${id}/input`, { text: "q1" });
    expect(await turnOf(id)).toEqual({ turn: first.body.turnId, status: "running" });
    const failed = await updatesDuring(id, () =>
      progress(id, first.body.turnId, { type: "terminal_failure", payload: { reason: "boom" } }),
    );
    expect(failed).toEqual([expect.objectContaining({ turn: null, status: "waiting_input" })]);
    // A client refetching history on that frame finds the failed turn already written.
    expect(failed[0]?.transcript).toContain('"failed":true');
    expect(await turnOf(id)).toEqual({ turn: null, status: "waiting_input" });

    const second = await api(`/api/sessions/${id}/input`, { text: "q2" });
    expect(await turnOf(id)).toEqual({ turn: second.body.turnId, status: "running" });
    const stopped = await updatesDuring(id, () => api(`/api/sessions/${id}/stop`, {}));
    expect(stopped).toEqual([expect.objectContaining({ turn: null, status: "idle" })]);
    expect(await turnOf(id)).toEqual({ turn: null, status: "idle" });
  });
});

describe("PTY session payload", () => {
  it("is unchanged: no currentTurnId, no multiAgent", () => {
    const store = new SessionStore();
    store.addManaged({
      id: "pty-1",
      projectPath: "/tmp/p",
      projectName: "p",
      branch: "main",
      status: "running",
      startedAt: new Date("2026-02-01T10:00:00Z"),
      completedAt: new Date("2026-02-01T10:05:00Z"),
      promptCount: 2,
      lastOutput: "",
    });
    const one = store.get("pty-1", new Set(["pty-1"]));
    expect(one).not.toHaveProperty("currentTurnId");
    expect(one).not.toHaveProperty("multiAgent");
    expect(JSON.stringify(store.list(new Set(["pty-1"])))).toBe(JSON.stringify([one]));
    // Recorded against the serializer before #1409.
    expect(JSON.stringify(one)).toMatchInlineSnapshot(
      `"{"isSubagent":false,"parentConversationId":null,"id":"pty-1","conversationId":"pty-1","provider":"claude-code","status":"running","lifecycle":"attached","lifecycleSource":"spawn","ownership":"managed","projectPath":"/tmp/p","projectName":"p","branch":"main","lastOutput":"","elapsedMs":300000,"promptCount":2,"startedAt":"2026-02-01T10:00:00.000Z","completedAt":"2026-02-01T10:05:00.000Z","subStatus":null,"promptSuggestion":null,"externalTurn":null,"inputNotSubmitted":null,"hasOpenPrompt":false,"ptyAttached":true}"`,
    );
  });
});
