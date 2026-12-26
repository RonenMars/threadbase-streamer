import { describe, expect, it, vi } from "vitest";
import {
  handleGetAttempt,
  handleGetRun,
  type RunState,
  reconcileRun,
} from "../../src/agent/handle-run-state";

const flow = { name: "build-feature", version: "1" };
const steps = [
  { id: "spec", kind: "agent" as const, role: "spec" },
  { id: "dev", label: "Developer", kind: "agent" as const, role: "dev" },
  { id: "review", kind: "decision" as const },
];

function state(over: Partial<RunState> = {}): RunState {
  return {
    flow,
    steps,
    attempts: [
      { step: "spec", attempt: 1, status: "done" },
      { step: "dev", attempt: 1, status: "done" },
      { step: "dev", attempt: 2, status: "done", sentBackBy: "review", notes: "add tests" },
    ],
    overruled: [],
    ...over,
  };
}

function makeDeps(
  opts: { session?: Record<string, unknown> | null; row?: Record<string, unknown> | null } = {},
) {
  const session =
    opts.session === null
      ? null
      : { id: "s1", status: "running", currentTurnId: "t1", ...opts.session };
  const row =
    opts.row === null
      ? null
      : { sessionId: "s1", latestTurnId: "t1", latestEnding: null, ...opts.row };
  const pendingPermission = new Map<string, any>();
  const pendingPermissionKey = new Map<string, string>();
  const prompts = new Map<string, { state: string }>();
  let next = 0;
  const deps = {
    sessionStore: {
      getManaged: vi.fn((id: string) => (id === "s1" ? session : null)),
      updateManaged: vi.fn((_id: string, u: Record<string, unknown>) =>
        Object.assign(session ?? {}, u),
      ),
    },
    agentRuns: {
      get: vi.fn((id: string) => (id === "s1" ? row : null)),
      recordEnding: vi.fn(),
      recordTurn: vi.fn(),
    },
    agentClient: {
      getRunState: vi.fn(async (_turnId: string) => state()),
      getAttemptOutput: vi.fn(async () => "the diff" as string | null),
      sendGateAnswer: vi.fn(async () => undefined),
    },
    getView: vi.fn((id: string) => ({ id, view: true })),
    wsHub: { broadcast: vi.fn() },
    pendingPermission,
    pendingPermissionKey,
    promptRegistry: {
      open: vi.fn(() => {
        const promptId = `p${++next}`;
        prompts.set(promptId, { state: "open" });
        return { promptId };
      }),
      get: vi.fn((id: string) => prompts.get(id)),
      transition: vi.fn((id: string, s: string) => prompts.set(id, { state: s })),
    },
  };
  return { deps: deps as any, raw: deps, session, row };
}

const card = {
  step: "review",
  attempt: 1,
  gateId: "g1",
  question: "Ship it?",
  options: ["Approve", "Request changes"],
};

describe("GET /api/sessions/:id/run", () => {
  it("returns the latest run's steps and attempt records", async () => {
    const { deps, raw } = makeDeps();
    const result = await handleGetRun("s1", deps);
    expect(raw.agentClient.getRunState).toHaveBeenCalledWith("t1");
    expect(result.status).toBe(200);
    expect(result.body.run).toEqual({ turnId: "t1", stale: false, ...state() });
  });

  it("asks about the row's run when the session holds no turn", async () => {
    const { deps, raw } = makeDeps({
      session: { currentTurnId: null },
      row: { latestTurnId: "t0" },
    });
    await handleGetRun("s1", deps);
    expect(raw.agentClient.getRunState).toHaveBeenCalledWith("t0");
  });

  it("prefers the run in flight to an older one the row names", async () => {
    const { deps, raw } = makeDeps({
      session: { currentTurnId: "t2" },
      row: { latestEnding: "stopped" },
    });
    raw.agentClient.getRunState.mockRejectedValueOnce(new Error("down"));
    const result = await handleGetRun("s1", deps);
    expect(raw.agentClient.getRunState).toHaveBeenCalledWith("t2");
    // The stored ending is t1's: it says nothing about t2.
    expect(result.body.run).toEqual({ turnId: "t2", stale: true });
  });

  it("answers from the row alone after a restart", async () => {
    const { deps, raw } = makeDeps({ session: null });
    const result = await handleGetRun("s1", deps);
    expect(raw.agentClient.getRunState).toHaveBeenCalledWith("t1");
    expect(result.status).toBe(200);
  });

  it("returns the stored ending, marked stale, when the run cannot be read", async () => {
    const { deps, raw } = makeDeps({
      session: { currentTurnId: null },
      row: { latestEnding: "stopped" },
    });
    raw.agentClient.getRunState.mockRejectedValueOnce(new Error("workflow not found"));
    const result = await handleGetRun("s1", deps);
    expect(result.status).toBe(200);
    expect(result.body.run).toEqual({ turnId: "t1", stale: true, ending: "stopped" });
  });

  it("returns no run for a session that has not sent a message", async () => {
    const { deps, raw } = makeDeps({
      session: { currentTurnId: null },
      row: { latestTurnId: null },
    });
    const result = await handleGetRun("s1", deps);
    expect(result).toEqual({ status: 200, body: { run: null } });
    expect(raw.agentClient.getRunState).not.toHaveBeenCalled();
  });

  it("answers 404 for a session it does not know", async () => {
    const { deps } = makeDeps();
    const result = await handleGetRun("nope", deps);
    expect(result.status).toBe(404);
    expect(result.body.code).toBe("SESSION_NOT_FOUND");
  });

  it("brings the session in line with what it read", async () => {
    const { deps, session } = makeDeps();
    (deps.agentClient.getRunState as any).mockResolvedValueOnce(state({ ending: "finished" }));
    await handleGetRun("s1", deps);
    expect(session).toMatchObject({ currentTurnId: null, ending: "finished" });
  });
});

describe("GET /api/sessions/:id/run/attempts/:step/:attempt", () => {
  it("returns one attempt's output", async () => {
    const { deps, raw } = makeDeps();
    const result = await handleGetAttempt("s1", "dev", "2", deps);
    expect(raw.agentClient.getAttemptOutput).toHaveBeenCalledWith("t1", "dev", 2);
    expect(result).toEqual({
      status: 200,
      body: { turnId: "t1", step: "dev", attempt: 2, output: "the diff" },
    });
  });

  it("answers 404 for an attempt that left no output", async () => {
    const { deps, raw } = makeDeps();
    raw.agentClient.getAttemptOutput.mockResolvedValueOnce(null);
    const result = await handleGetAttempt("s1", "dev", "9", deps);
    expect(result.status).toBe(404);
    expect(result.body.code).toBe("ATTEMPT_NOT_FOUND");
  });

  it.each(["0", "-1", "1.5", "x"])("refuses attempt %s", async (attempt) => {
    const { deps, raw } = makeDeps();
    const result = await handleGetAttempt("s1", "dev", attempt, deps);
    expect(result.status).toBe(400);
    expect(raw.agentClient.getAttemptOutput).not.toHaveBeenCalled();
  });

  it("answers 503 when multi-agent runs are off", async () => {
    const { deps } = makeDeps();
    const result = await handleGetAttempt("s1", "dev", "1", { ...deps, agentClient: null });
    expect(result).toMatchObject({ status: 503, body: { error: "multi-agent runs are off" } });
  });

  it("answers 503 when the run cannot be read", async () => {
    const { deps, raw } = makeDeps();
    raw.agentClient.getAttemptOutput.mockRejectedValueOnce(new Error("down"));
    const result = await handleGetAttempt("s1", "dev", "1", deps);
    expect(result.status).toBe(503);
    expect(result.body.code).toBe("TEMPORAL_UNAVAILABLE");
  });

  it("answers 404 when the session has no run", async () => {
    const { deps } = makeDeps({ session: { currentTurnId: null }, row: { latestTurnId: null } });
    expect((await handleGetAttempt("s1", "dev", "1", deps)).status).toBe(404);
    expect((await handleGetAttempt("nope", "dev", "1", deps)).status).toBe(404);
  });
});

describe("reconcileRun", () => {
  it("ends a run whose final event was lost: stores the ending and releases the turn lock", () => {
    const { deps, raw, session } = makeDeps();
    reconcileRun("s1", "t1", state({ ending: "finished" }), deps);
    expect(raw.agentRuns.recordEnding).toHaveBeenCalledWith("s1", "t1", "finished");
    expect(session).toMatchObject({
      currentTurnId: null,
      status: "waiting_input",
      ending: "finished",
    });
    expect(raw.wsHub.broadcast).toHaveBeenCalledWith({
      type: "session_update",
      session: { id: "s1", view: true },
    });
  });

  it("closes the ended run's open card", () => {
    const { deps, raw } = makeDeps();
    raw.pendingPermission.set("s1", {
      gateId: "g1",
      agentTurnId: "t1",
      options: [],
      promptId: "p9",
    });
    reconcileRun("s1", "t1", state({ ending: "stopped" }), deps);
    expect(raw.pendingPermission.has("s1")).toBe(false);
    expect(raw.wsHub.broadcast).toHaveBeenCalledWith({
      type: "permission_cancelled",
      sessionId: "s1",
    });
  });

  it("leaves another run's card and lock alone", () => {
    const { deps, raw, session } = makeDeps({ session: { currentTurnId: "t2" } });
    raw.pendingPermission.set("s1", { gateId: "g2", agentTurnId: "t2", options: [] });
    reconcileRun("s1", "t1", state({ ending: "finished" }), deps);
    expect(session).toMatchObject({ currentTurnId: "t2", status: "running" });
    expect(session).not.toHaveProperty("ending");
    expect(raw.pendingPermission.get("s1")?.gateId).toBe("g2");
    expect(raw.agentRuns.recordEnding).not.toHaveBeenCalled();
  });

  it("takes the turn lock back for a run still in flight", () => {
    const { deps, raw, session } = makeDeps({ session: { currentTurnId: null, status: "idle" } });
    reconcileRun("s1", "t1", state(), deps);
    expect(session).toMatchObject({
      currentTurnId: "t1",
      status: "running",
      eventTurnId: "t1",
      flow,
    });
    expect(raw.agentRuns.recordTurn).toHaveBeenCalledWith("s1", "t1");
    expect(raw.agentRuns.recordEnding).not.toHaveBeenCalled();
  });

  it("registers the open card once, with the step that asks", () => {
    const { deps, raw, session } = makeDeps({ session: { currentTurnId: null } });
    reconcileRun("s1", "t1", state({ card }), deps);
    reconcileRun("s1", "t1", state({ card }), deps);
    expect(raw.promptRegistry.open).toHaveBeenCalledTimes(1);
    expect(raw.pendingPermission.get("s1")).toMatchObject({
      prompt: "Ship it?",
      gateId: "g1",
      agentTurnId: "t1",
      promptId: "p1",
      options: [
        { index: 1, label: "Approve" },
        { index: 2, label: "Request changes" },
      ],
      flow,
      step: { id: "review", label: "review", kind: "decision", position: 3, attempt: 1 },
    });
    expect(raw.wsHub.broadcast).toHaveBeenCalledWith(
      expect.objectContaining({ type: "permission", sessionId: "s1", gateId: "g1" }),
    );
    expect(session).toMatchObject({ currentTurnId: "t1", status: "waiting_input" });
  });

  it("does not bring back the card of a run the person stopped", () => {
    const { deps, raw } = makeDeps({ session: { stoppedTurnId: "t1" } });
    reconcileRun("s1", "t1", state({ card }), deps);
    expect(raw.pendingPermission.has("s1")).toBe(false);
    expect(raw.promptRegistry.open).not.toHaveBeenCalled();
  });

  it("names a labelled step by its label and keeps its role", () => {
    const { deps, raw } = makeDeps();
    reconcileRun("s1", "t1", state({ card: { ...card, step: "dev", attempt: 2 } }), deps);
    expect(raw.pendingPermission.get("s1").step).toEqual({
      id: "dev",
      label: "Developer",
      kind: "agent",
      position: 2,
      attempt: 2,
      role: "dev",
    });
  });

  it("does nothing to a session it does not hold, but still updates the row", () => {
    const { deps, raw } = makeDeps({ session: null });
    reconcileRun("s1", "t1", state({ ending: "failed" }), deps);
    expect(raw.agentRuns.recordEnding).toHaveBeenCalledWith("s1", "t1", "failed");
    expect(raw.sessionStore.updateManaged).not.toHaveBeenCalled();
  });
});
