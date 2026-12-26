import { describe, expect, it, vi } from "vitest";
import { handleSendAgentInput } from "../../src/agent/handle-send-agent-input";

function makeDeps(sessionOverrides: Record<string, unknown> = {}) {
  const session = {
    id: "sess_test",
    conversationId: "conv_test",
    currentTurnId: null,
    status: "waiting_input",
    promptCount: 0,
    ...sessionOverrides,
  };
  const sessionStore = {
    getManaged: vi.fn(() => session),
  };
  const agentClient = {
    sendUserInput: vi.fn(async () => undefined),
  };
  const agentConfig = {
    enabled: true,
    payload: { limitBytes: 1572864, trajectoryLogBytes: 512000, trajectoryLogTurns: 20 },
    sessionBusyRetryMs: 1000,
  };
  const conversationWriter = {
    appendUserTurn: vi.fn(async () => undefined),
    readTurns: vi.fn(async () => []),
  };
  const agentRuns = { recordTurn: vi.fn(), get: vi.fn(() => null) };
  return { sessionStore, agentClient, agentConfig, conversationWriter, agentRuns, session };
}

describe("handleSendAgentInput", () => {
  it("returns 400 INPUT_REQUIRED when text is missing", async () => {
    const deps = makeDeps();
    const result = await handleSendAgentInput("sess_test", {}, deps as any);
    expect(result.status).toBe(400);
    expect(result.body.code).toBe("INPUT_REQUIRED");
  });

  it("returns 400 INPUT_REQUIRED when text is empty string", async () => {
    const deps = makeDeps();
    const result = await handleSendAgentInput("sess_test", { text: "" }, deps as any);
    expect(result.status).toBe(400);
    expect(result.body.code).toBe("INPUT_REQUIRED");
  });

  it("returns 404 SESSION_NOT_FOUND when session is missing", async () => {
    const deps = makeDeps();
    deps.sessionStore.getManaged.mockReturnValueOnce(null);
    const result = await handleSendAgentInput("sess_missing", { text: "hi" }, deps as any);
    expect(result.status).toBe(404);
    expect(result.body.code).toBe("SESSION_NOT_FOUND");
  });

  it("returns 429 SESSION_BUSY when currentTurnId is set", async () => {
    const deps = makeDeps({ currentTurnId: "turn_running" });
    const result = await handleSendAgentInput("sess_test", { text: "hi" }, deps as any);
    expect(result.status).toBe(429);
    expect(result.body.code).toBe("SESSION_BUSY");
    expect(result.body.retryAfterMs).toBe(1000);
    expect(deps.agentClient.sendUserInput).not.toHaveBeenCalled();
  });

  it("returns 202 with turnId on happy path", async () => {
    const deps = makeDeps();
    const result = await handleSendAgentInput("sess_test", { text: "hello" }, deps as any);
    expect(result.status).toBe(202);
    expect(typeof result.body.turnId).toBe("string");
    expect(result.body.status).toBe("queued");
    expect(deps.agentClient.sendUserInput).toHaveBeenCalledOnce();
  });

  it("sets currentTurnId on the session record before sending the signal", async () => {
    const deps = makeDeps();
    await handleSendAgentInput("sess_test", { text: "hello" }, deps as any);
    expect(deps.session.currentTurnId).toBeTruthy();
    expect(typeof deps.session.currentTurnId).toBe("string");
  });

  it("returns 413 SESSION_HISTORY_FULL when payload exceeds limit", async () => {
    const deps = makeDeps();
    deps.agentConfig.payload.limitBytes = 50; // force exceedance (signal serializes to ~76 bytes)
    const result = await handleSendAgentInput("sess_test", { text: "hello" }, deps as any);
    expect(result.status).toBe(413);
    expect(result.body.code).toBe("SESSION_HISTORY_FULL");
    expect(result.body.limitBytes).toBe(50);
    expect(deps.agentClient.sendUserInput).not.toHaveBeenCalled();
    expect(deps.session.currentTurnId).toBeNull();
  });

  it("releases the lock when the history cannot be read, so the next input can proceed", async () => {
    const deps = makeDeps();
    deps.conversationWriter.readTurns.mockRejectedValueOnce(new Error("EACCES"));
    await expect(handleSendAgentInput("sess_test", { text: "hi" }, deps as any)).rejects.toThrow(
      "EACCES",
    );
    expect(deps.agentClient.sendUserInput).not.toHaveBeenCalled();
    expect(deps.session.currentTurnId).toBeNull();
  });

  it("returns 503 TEMPORAL_UNAVAILABLE when sendUserInput throws", async () => {
    const deps = makeDeps();
    deps.agentClient.sendUserInput.mockRejectedValueOnce(new Error("temporal down"));
    const result = await handleSendAgentInput("sess_test", { text: "hi" }, deps as any);
    expect(result.status).toBe(503);
    expect(result.body.code).toBe("TEMPORAL_UNAVAILABLE");
    // Lock must be released after Temporal failure so the next POST can proceed.
    expect(deps.session.currentTurnId).toBeNull();
  });
});

describe("handleSendAgentInput — an accepted turn", () => {
  it("saves the prompt, counts it and sets the session running", async () => {
    const deps = makeDeps();
    const result = await handleSendAgentInput("sess_test", { text: "hello" }, deps as any);
    expect(deps.conversationWriter.appendUserTurn).toHaveBeenCalledWith({
      sessionId: "sess_test",
      turnId: result.body.turnId,
      content: "hello",
      timestamp: expect.any(Number),
    });
    expect(deps.session.promptCount).toBe(1);
    expect(deps.session.status).toBe("running");
  });

  it("does none of that when the signal fails", async () => {
    const deps = makeDeps();
    deps.agentClient.sendUserInput.mockRejectedValueOnce(new Error("temporal down"));
    await handleSendAgentInput("sess_test", { text: "hi" }, deps as any);
    expect(deps.conversationWriter.appendUserTurn).not.toHaveBeenCalled();
    expect(deps.session.promptCount).toBe(0);
    expect(deps.session.status).toBe("waiting_input");
  });

  it("does not set running again when the turn already ended", async () => {
    const deps = makeDeps();
    deps.agentClient.sendUserInput.mockImplementationOnce(async () => {
      (deps.session as { currentTurnId: string | null }).currentTurnId = null;
    });
    await handleSendAgentInput("sess_test", { text: "hi" }, deps as any);
    expect(deps.session.status).toBe("waiting_input");
  });

  it("records the run in flight, so it is known after a restart", async () => {
    const deps = makeDeps();
    const result = await handleSendAgentInput("sess_test", { text: "hi" }, deps as any);
    expect(deps.agentRuns.recordTurn).toHaveBeenCalledWith("sess_test", result.body.turnId);
  });

  it("records no run when the signal fails", async () => {
    const deps = makeDeps();
    deps.agentClient.sendUserInput.mockRejectedValueOnce(new Error("temporal down"));
    await handleSendAgentInput("sess_test", { text: "hi" }, deps as any);
    expect(deps.agentRuns.recordTurn).not.toHaveBeenCalled();
  });

  it("still answers 202 when the run cannot be recorded", async () => {
    const deps = makeDeps();
    deps.agentRuns.recordTurn.mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    const result = await handleSendAgentInput("sess_test", { text: "hi" }, deps as any);
    expect(result.status).toBe(202);
  });

  it("still answers 202 when the prompt cannot be saved", async () => {
    const deps = makeDeps();
    deps.conversationWriter.appendUserTurn.mockRejectedValueOnce(new Error("disk full"));
    const result = await handleSendAgentInput("sess_test", { text: "hi" }, deps as any);
    expect(result.status).toBe(202);
  });
});

describe("handleSendAgentInput — a rerun button", () => {
  it("sends the choice and the run's id, and writes the button's label", async () => {
    const deps = makeDeps({
      step: { id: "dev", label: "Developer", kind: "agent", position: 2, attempt: 1 },
    });
    const result = await handleSendAgentInput(
      "sess_test",
      { rerun: { choice: "continue", runId: "turn_7", extra: "dropped" } } as any,
      deps as any,
    );
    expect(result.status).toBe(202);
    const signal = deps.agentClient.sendUserInput.mock.calls[0][1] as any;
    expect(signal.rerun).toEqual({ choice: "continue", runId: "turn_7" });
    expect(signal.prompt).toBe("Continue from Developer");
    expect(deps.conversationWriter.appendUserTurn).toHaveBeenCalledWith(
      expect.objectContaining({ content: "Continue from Developer" }),
    );
  });

  it("labels a run from the start", async () => {
    const deps = makeDeps();
    await handleSendAgentInput(
      "sess_test",
      { rerun: { choice: "start", runId: "turn_7" } },
      deps as any,
    );
    const signal = deps.agentClient.sendUserInput.mock.calls[0][1] as any;
    expect(signal.rerun).toEqual({ choice: "start", runId: "turn_7" });
    expect(signal.prompt).toBe("Run again from the start");
  });

  it("names a step by its English label, or its id", async () => {
    const en = makeDeps({
      step: { id: "dev", label: { he: "מפתח", en: "Dev" }, kind: "agent", position: 2, attempt: 1 },
    });
    await handleSendAgentInput(
      "sess_test",
      { rerun: { choice: "continue", runId: "t" } },
      en as any,
    );
    expect((en.agentClient.sendUserInput.mock.calls[0][1] as any).prompt).toBe("Continue from Dev");
    const id = makeDeps({
      step: { id: "dev", label: { he: "מפתח" }, kind: "agent", position: 2, attempt: 1 },
    });
    await handleSendAgentInput(
      "sess_test",
      { rerun: { choice: "continue", runId: "t" } },
      id as any,
    );
    expect((id.agentClient.sendUserInput.mock.calls[0][1] as any).prompt).toBe("Continue from dev");
  });

  it.each([
    [{ choice: "again", runId: "t" }],
    [{ choice: "start", runId: "" }],
    [{ choice: "start" }],
    ["start"],
    [null],
  ])("refuses a malformed rerun %j", async (rerun) => {
    const deps = makeDeps();
    const result = await handleSendAgentInput(
      "sess_test",
      { text: "hi", rerun } as any,
      deps as any,
    );
    expect(result.status).toBe(400);
    expect(result.body.code).toBe("INPUT_REQUIRED");
    expect(deps.agentClient.sendUserInput).not.toHaveBeenCalled();
  });

  it("sends no rerun with a plain message", async () => {
    const deps = makeDeps();
    await handleSendAgentInput("sess_test", { text: "hello" }, deps as any);
    expect(deps.agentClient.sendUserInput.mock.calls[0][1]).not.toHaveProperty("rerun");
  });
});
