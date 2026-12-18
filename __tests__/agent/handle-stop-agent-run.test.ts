import { handleStopAgentRun } from "../../src/agent/handle-stop-agent-run";
import type { ManagedSession, WSMessage } from "../../src/types";

function makeDeps(
  session: Partial<ManagedSession> | null,
  stopRun: (sessionId: string, turnId: string) => Promise<void> = async () => {},
) {
  const stored = session
    ? ({ id: "s1", status: "running", flow: { name: "default" }, ...session } as ManagedSession)
    : null;
  const calls: string[] = [];
  const sessionStore = {
    getManaged: vi.fn(() => stored),
    updateManaged: vi.fn((_id: string, updates: Partial<ManagedSession>) =>
      stored ? Object.assign(stored, updates) : null,
    ),
  };
  const deps = {
    sessionStore,
    agentClient: {
      stopRun: vi.fn(async (sessionId: string, turnId: string) => {
        await stopRun(sessionId, turnId);
        calls.push("signal");
      }),
    },
    closeGate: vi.fn((turnId: string) => {
      calls.push(`close:${turnId}`);
    }),
    getView: vi.fn(() => (stored ? { id: stored.id, status: stored.status } : null)),
    recordEnding: vi.fn(),
    broadcast: vi.fn((_msg: WSMessage) => {}),
  };
  return { deps, stored, calls };
}

const failing = () => async () => {
  throw new Error("Temporal unavailable");
};

describe("handleStopAgentRun", () => {
  it("signals the turn's stop, then closes its card", async () => {
    const { deps, calls } = makeDeps({ currentTurnId: "t1", eventTurnId: "t1" });
    const result = await handleStopAgentRun("s1", deps);
    expect(result).toEqual({ status: 200, body: { ok: true } });
    expect(deps.agentClient.stopRun).toHaveBeenCalledWith("s1", "t1");
    expect(calls).toEqual(["signal", "close:t1"]);
  });

  it("leaves a started run to end itself", async () => {
    const { deps, stored } = makeDeps({ currentTurnId: "t1", eventTurnId: "t1" });
    await handleStopAgentRun("s1", deps);
    expect(stored?.currentTurnId).toBe("t1");
    expect(deps.recordEnding).not.toHaveBeenCalled();
    expect(deps.broadcast).not.toHaveBeenCalled();
  });

  it("answers 503 and leaves the card open when Temporal refuses the signal", async () => {
    const { deps, stored } = makeDeps({ currentTurnId: "t1", eventTurnId: "t1" }, failing());
    const result = await handleStopAgentRun("s1", deps);
    expect(result.status).toBe(503);
    expect(result.body).toMatchObject({ code: "TEMPORAL_UNAVAILABLE" });
    expect(deps.closeGate).not.toHaveBeenCalled();
    expect(stored?.stoppedTurnId).toBeUndefined();
  });

  it("ends a run that has sent no event itself", async () => {
    const { deps, stored } = makeDeps({ currentTurnId: "t2", eventTurnId: "t1" });
    const result = await handleStopAgentRun("s1", deps);
    expect(result.status).toBe(200);
    expect(deps.agentClient.stopRun).toHaveBeenCalledWith("s1", "t2");
    expect(stored).toMatchObject({
      currentTurnId: null,
      status: "waiting_input",
      ending: "stopped",
      stoppedTurnId: "t2",
    });
    expect(deps.recordEnding).toHaveBeenCalledWith("s1", "t2", "stopped");
    expect(deps.broadcast).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "agent_output",
        sessionId: "s1",
        turnId: "t2",
        stage: "done",
        ending: "stopped",
        flow: { name: "default" },
      }),
    );
    expect(deps.broadcast).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "session_update",
        session: { id: "s1", status: "waiting_input" },
      }),
    );
  });

  it("ends a never-started run even when Temporal refuses the signal", async () => {
    const { deps, stored } = makeDeps({ currentTurnId: "t2" }, failing());
    const result = await handleStopAgentRun("s1", deps);
    expect(result.status).toBe(503);
    expect(stored?.currentTurnId).toBe("t2");
  });

  it("answers 409 for a worker that sends no flow, without a signal", async () => {
    const { deps } = makeDeps({ currentTurnId: "t1", eventTurnId: "t1", flow: undefined });
    const result = await handleStopAgentRun("s1", deps);
    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ code: "RUN_STOP_UNSUPPORTED" });
    expect(deps.agentClient.stopRun).not.toHaveBeenCalled();
    expect(deps.closeGate).not.toHaveBeenCalled();
  });

  it("answers success and sends nothing with no run in progress", async () => {
    const { deps } = makeDeps({ currentTurnId: null, status: "waiting_input" });
    const result = await handleStopAgentRun("s1", deps);
    expect(result).toEqual({ status: 200, body: { ok: true } });
    expect(deps.agentClient.stopRun).not.toHaveBeenCalled();
  });

  it("answers 404 for an unknown session", async () => {
    const { deps } = makeDeps(null);
    expect((await handleStopAgentRun("s1", deps)).status).toBe(404);
  });

  it("sends one signal for two cancels and answers both", async () => {
    for (const eventTurnId of ["t1", undefined]) {
      const { deps } = makeDeps({ currentTurnId: "t1", eventTurnId });
      const first = await handleStopAgentRun("s1", deps);
      const second = await handleStopAgentRun("s1", deps);
      expect([first.status, second.status]).toEqual([200, 200]);
      expect(deps.agentClient.stopRun).toHaveBeenCalledOnce();
      expect(deps.broadcast).toHaveBeenCalledTimes(eventTurnId ? 0 : 2);
    }
  });
});
