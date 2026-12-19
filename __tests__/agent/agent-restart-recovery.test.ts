// A streamer restart with multi-agent sessions open: each comes back from
// agent_runs before the progress route takes posts, and its run is read again.
import crypto from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { sendGateAnswer, getRunState, endSession } = vi.hoisted(() => ({
  sendGateAnswer: vi.fn(async (_turnId: string, _payload: unknown) => undefined),
  getRunState: vi.fn(async (_turnId: string): Promise<any> => {
    throw new Error("unreachable");
  }),
  endSession: vi.fn(async () => undefined),
}));

vi.mock("../../src/agent/agent-client", () => ({
  createAgentClient: () => ({
    startSession: async () => "wf",
    sendUserInput: async () => undefined,
    sendGateAnswer,
    endSession,
    getSessionStage: async () => "done",
    getRunState,
    getAttemptOutput: async () => null,
  }),
}));
vi.mock("../../src/process-discovery", () => ({
  discoverClaudeProcesses: vi.fn().mockReturnValue([]),
}));

import { refreshOpenRuns, registerOpenRuns } from "../../src/agent/handle-run-state";
import { agentRunsFor } from "../../src/db/repositories/agent-runs.repository";
import { StreamerServer } from "../../src/server";

const API_KEY = "tb_test_key_agent_restart";
const SECRET = "restart-secret";
const OPTIONS = ["Approve", "Request changes"];
const card = {
  step: "review",
  attempt: 1,
  gateId: "gate_9",
  question: "Ship it?",
  options: OPTIONS,
};
const runState = (over: object = {}) => ({
  flow: { name: "default", version: "1" },
  steps: [{ id: "review", kind: "decision" }],
  attempts: [],
  overruled: [],
  ...over,
});

describe("multi-agent sessions across a streamer restart", () => {
  let tmpBase: string;
  let server: StreamerServer | null = null;
  let baseUrl: string;

  const boot = async () => {
    server = new StreamerServer({
      port: 0,
      apiKey: API_KEY,
      localNoAuth: false,
      verbose: false,
      cacheDir: join(tmpBase, "cache"),
      runtimeDbPath: join(tmpBase, "runtime.db"),
      browseRoot: tmpBase,
      scanProfiles: [{ id: "test", label: "Test", configDir: tmpBase, enabled: true, emoji: "🧪" }],
    });
    await server.listen(0);
    baseUrl = `http://localhost:${server.port}`;
    (server as any).checkSessionStartRateLimit = () => true;
  };
  const restart = async () => {
    await server?.close();
    await boot();
  };
  const managed = (id: string) => (server as any).sessionStore.getManaged(id);

  const api = async (path: string, body?: object) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method: body ? "POST" : "GET",
      headers: { Authorization: `Bearer ${API_KEY}`, "content-type": "application/json" },
      ...(body && { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: (await res.json()) as any };
  };

  const startTurn = async (path?: string) => {
    const started = await api("/api/sessions/start", { flow: "default", ...(path && { path }) });
    expect(started.status).toBe(200);
    const id: string = started.body.sessionId;
    const input = await api(`/api/sessions/${id}/input`, { text: "question" });
    expect(input.status).toBe(202);
    return { id, turnId: input.body.turnId as string };
  };

  const pendingPrompts = async (id: string) => {
    const list = await api("/api/sessions?limit=200");
    return list.body.sessions.find((s: any) => s.id === id)?.pendingPrompts ?? [];
  };

  beforeAll(() => {
    vi.stubEnv("MULTI_AGENT_FLOW", "true");
    vi.stubEnv("PROGRESS_HMAC_SECRET", SECRET);
  });
  afterAll(() => vi.unstubAllEnvs());

  beforeEach(async () => {
    tmpBase = realpathSync.native(mkdtempSync(join(tmpdir(), "threadbase-agent-restart-")));
    mkdirSync(join(tmpBase, "projects"), { recursive: true });
    vi.stubEnv("THREADBASE_CONVERSATIONS_DIR", join(tmpBase, "conversations"));
    getRunState.mockReset();
    getRunState.mockRejectedValue(new Error("unreachable"));
    sendGateAnswer.mockClear();
    await boot();
  });

  afterEach(async () => {
    await server?.close();
    server = null;
    rmSync(tmpBase, { recursive: true, force: true });
  });

  it("AE7: a run waiting on a decision comes back with its card, and an answer reaches the run", async () => {
    const { id, turnId } = await startTurn();
    getRunState.mockResolvedValue(runState({ card }));
    await restart();

    expect(managed(id)).toMatchObject({ conversationId: id });
    await vi.waitFor(async () => expect(await pendingPrompts(id)).toHaveLength(1));
    expect(getRunState).toHaveBeenCalledWith(turnId);
    expect(managed(id)).toMatchObject({ currentTurnId: turnId, status: "waiting_input" });

    const [prompt] = await pendingPrompts(id);
    const res = await api(`/api/sessions/${id}/prompt/answer`, {
      promptId: prompt.promptId,
      revision: prompt.revision,
      responses: [
        {
          questionId: prompt.questions[0].questionId,
          optionIds: [prompt.questions[0].options[0].optionId],
        },
      ],
      idempotencyKey: crypto.randomUUID(),
    });
    expect(res.status).toBe(200);
    expect(sendGateAnswer).toHaveBeenCalledWith(turnId, { gateId: "gate_9", optionIndex: 0 });
  });

  it("boots with the orchestrator unreachable: the session is back at once and takes progress posts", async () => {
    const { id, turnId } = await startTurn();
    await restart();

    // Still holding the run: nothing has said it ended.
    expect(managed(id)).toMatchObject({ currentTurnId: turnId, status: "running" });
    const timestamp = Math.floor(Date.now() / 1000);
    const raw = JSON.stringify({
      sessionId: id,
      turnId,
      eventId: "evt_after_restart",
      seq: 1,
      timestamp,
      type: "stage_change",
      stage: "dev",
    });
    const res = await fetch(`${baseUrl}/internal/sessions/${id}/progress`, {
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
  });

  it("AE26: a folder's unfinished list names the run that stopped and leaves out the one that finished", async () => {
    mkdirSync(join(tmpBase, "app"));
    mkdirSync(join(tmpBase, "other"));
    const stopped = await startTurn("app");
    const finished = await startTurn("app");
    const running = await startTurn("app");
    await startTurn("other");
    const repo = agentRunsFor((server as any).runtimeStore)!;
    repo.recordEnding(stopped.id, stopped.turnId, "stopped");
    repo.recordEnding(finished.id, finished.turnId, "finished");

    const folder = join(tmpBase, "app");
    for (const q of [folder, `${folder}/`]) {
      const res = await api(`/api/sessions?unfinishedIn=${encodeURIComponent(q)}`);
      expect(res.status).toBe(200);
      expect(res.body.map((s: any) => s.id).sort()).toEqual([stopped.id, running.id].sort());
    }
  });

  it("AE26: the conversation read names the flow its latest run used, and none with no run", async () => {
    const { id } = await startTurn();
    const read = await api(`/api/conversations/${id}`);
    expect(read.status).toBe(200);
    expect(read.body.meta.flow).toMatchObject({ name: "default" });

    agentRunsFor((server as any).runtimeStore)!.remove(id);
    const bare = await api(`/api/conversations/${id}`);
    expect(bare.status).toBe(200);
    expect(bare.body.meta).not.toHaveProperty("flow");
  });

  it("a session ended before the restart stays ended", async () => {
    const { id } = await startTurn();
    expect((await api(`/api/sessions/${id}/stop`, {})).status).toBe(200);
    await restart();
    expect(managed(id)).toBeNull();
  });
});

describe("registerOpenRuns", () => {
  const row = (over: object) => ({
    sessionId: "s1",
    conversationId: "c1",
    projectPath: "/work/app",
    latestTurnId: null,
    latestEnding: null,
    createdAt: 1_000,
    ...over,
  });
  const makeDeps = (rows: object[], existing: string[] = []) => {
    const store = new Map<string, any>(existing.map((id) => [id, { id }]));
    return {
      store,
      deps: {
        sessionStore: {
          getManaged: (id: string) => store.get(id) ?? null,
          addManaged: vi.fn((s: any) => store.set(s.id, s)),
          initAgentSession: vi.fn(),
        },
        agentRuns: { listOpen: () => rows },
        dedupeCapacity: 7,
      },
    };
  };

  it("registers each open row, holding the lock only for a run with no ending", () => {
    const { store, deps } = makeDeps([
      row({ sessionId: "s1", latestTurnId: "t1" }),
      row({ sessionId: "s2", latestTurnId: "t2", latestEnding: "stopped" }),
      row({ sessionId: "s3" }),
    ]);
    expect(registerOpenRuns(deps as any)).toEqual(["s1", "s2", "s3"]);
    expect(store.get("s1")).toMatchObject({
      conversationId: "c1",
      projectPath: "/work/app",
      status: "running",
      currentTurnId: "t1",
      startedAt: new Date(1_000),
    });
    expect(store.get("s2")).toMatchObject({
      status: "waiting_input",
      currentTurnId: null,
      ending: "stopped",
    });
    expect(store.get("s3")).toMatchObject({ status: "waiting_input", currentTurnId: null });
    expect(store.get("s3")).not.toHaveProperty("ending");
    expect(deps.sessionStore.initAgentSession).toHaveBeenCalledWith("s1", 7);
  });

  it("leaves a session already in the store alone", () => {
    const { store, deps } = makeDeps([row({ latestTurnId: "t1" })], ["s1"]);
    expect(registerOpenRuns(deps as any)).toEqual([]);
    expect(store.get("s1")).toEqual({ id: "s1" });
  });
});

describe("refreshOpenRuns", () => {
  const makeDeps = (getRunState: (turnId: string) => Promise<any>) => {
    const session: any = { id: "s1", status: "running", currentTurnId: "t1" };
    return {
      session,
      deps: {
        sessionStore: {
          getManaged: (id: string) => (id === "s1" ? session : null),
          updateManaged: (_id: string, u: object) => Object.assign(session, u),
        },
        agentRuns: {
          get: (id: string) =>
            id === "s1" ? { sessionId: "s1", latestTurnId: "t1", latestEnding: null } : null,
          recordEnding: vi.fn(),
          recordTurn: vi.fn(),
        },
        agentClient: { getRunState: vi.fn(getRunState) },
        getView: () => null,
        wsHub: { broadcast: vi.fn() },
        pendingPermission: new Map(),
        pendingPermissionKey: new Map(),
        promptRegistry: { open: () => ({ promptId: "p1" }), get: () => null, transition: vi.fn() },
      },
    };
  };

  it("reads each run again and brings its session in line", async () => {
    const { session, deps } = makeDeps(async () => runState({ ending: "finished" }));
    await refreshOpenRuns(["s1", "gone"], deps as any, []);
    expect(deps.agentClient.getRunState).toHaveBeenCalledTimes(1);
    expect(session).toMatchObject({ currentTurnId: null, ending: "finished" });
  });

  it("tries again after each delay until the orchestrator answers", async () => {
    let calls = 0;
    const { session, deps } = makeDeps(async () => {
      if (++calls < 3) throw new Error("unreachable");
      return runState({ card });
    });
    await refreshOpenRuns(["s1"], deps as any, [1, 1, 1]);
    expect(calls).toBe(3);
    expect(session.status).toBe("waiting_input");
    expect(deps.pendingPermission.get("s1")).toMatchObject({ gateId: "gate_9" });
  });

  it("gives up once the delays run out", async () => {
    const { session, deps } = makeDeps(async () => {
      throw new Error("unreachable");
    });
    await refreshOpenRuns(["s1"], deps as any, [1, 1]);
    expect(deps.agentClient.getRunState).toHaveBeenCalledTimes(3);
    expect(session).toMatchObject({ status: "running", currentTurnId: "t1" });
  });

  it("reads nothing for a session with no run", async () => {
    const { session, deps } = makeDeps(async () => runState());
    session.currentTurnId = null;
    deps.agentRuns.get = () => ({ sessionId: "s1", latestTurnId: null, latestEnding: null });
    await refreshOpenRuns(["s1"], deps as any, []);
    expect(deps.agentClient.getRunState).not.toHaveBeenCalled();
  });
});
