import crypto from "node:crypto";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { createProgressDedupeLRU } from "../../src/agent/dedupe";
import { createProgressRoutes } from "../../src/api/routes/progress.routes";

const SECRET = "unit-secret";

const TS = String(Math.floor(Date.now() / 1000));

function sign(body: string) {
  return crypto.createHmac("sha256", SECRET).update(`${TS}.${body}`).digest("hex");
}

function makeDeps(sessionOverrides: Record<string, unknown> = {}) {
  const session = {
    id: "sess_test",
    currentTurnId: "turn_running",
    progressDedupeIds: createProgressDedupeLRU(64),
    ...sessionOverrides,
  };
  const sessionStore = {
    getManaged: vi.fn(() => session),
    updateManaged: vi.fn(),
    get: vi.fn(),
  };
  const wsHub = { broadcast: vi.fn() };
  const conversationWriter = {
    appendAssistantTurn: vi.fn(async () => undefined),
    appendFailedTurn: vi.fn(
      async (_a: { sessionId: string; turnId: string; reason: string }) => {},
    ),
  };
  const agentConfig = {
    enabled: true,
    webhook: { hmacSecret: SECRET, timestampSkewSeconds: 300 },
    dedupe: { perSessionCapacity: 64 },
  };
  return {
    sessionStore,
    wsHub,
    conversationWriter,
    agentConfig,
    session,
    ptyAttachedIds: () => new Set<string>(),
    pendingPermission: new Map(),
    pendingPermissionKey: new Map(),
  };
}

function makeApp(deps: ReturnType<typeof makeDeps>) {
  const app = new Hono();
  app.route("/internal", createProgressRoutes(deps as any));
  return app;
}

async function post(app: Hono, sessionId: string, body: object): Promise<Response> {
  const raw = JSON.stringify(body);
  return app.request(`/internal/sessions/${sessionId}/progress`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-progress-signature": sign(raw),
      "x-timestamp": TS,
      "x-progress-event-id": (body as { eventId: string }).eventId,
    },
    body: raw,
  });
}

describe("progress route — lock release", () => {
  it("clears session.currentTurnId on stage=done for the matching turn", async () => {
    const deps = makeDeps();
    const app = makeApp(deps);
    const event = {
      sessionId: "sess_test",
      turnId: "turn_running",
      eventId: "evt_1",
      seq: 0,
      type: "agent_output",
      stage: "done",
      timestamp: Math.floor(Date.now() / 1000),
      payload: { content: "answer" },
    };
    const res = await post(app, "sess_test", event);
    expect(res.status).toBe(200);
    expect(deps.session.currentTurnId).toBeNull();
  });

  it("clears session.currentTurnId on terminal_failure for the matching turn", async () => {
    const deps = makeDeps();
    const app = makeApp(deps);
    const event = {
      sessionId: "sess_test",
      turnId: "turn_running",
      eventId: "evt_2",
      seq: 0,
      type: "terminal_failure",
      timestamp: Math.floor(Date.now() / 1000),
      payload: { reason: "boom" },
    };
    const res = await post(app, "sess_test", event);
    expect(res.status).toBe(200);
    expect(deps.session.currentTurnId).toBeNull();
  });

  it("does NOT clear currentTurnId when the event is for a different turn", async () => {
    const deps = makeDeps({ currentTurnId: "turn_running" });
    const app = makeApp(deps);
    const event = {
      sessionId: "sess_test",
      turnId: "turn_other", // not the running one
      eventId: "evt_3",
      seq: 0,
      type: "agent_output",
      stage: "done",
      timestamp: Math.floor(Date.now() / 1000),
      payload: { content: "stale" },
    };
    await post(app, "sess_test", event);
    expect(deps.session.currentTurnId).toBe("turn_running");
  });

  it("does NOT clear currentTurnId on stage=processing or stage=review", async () => {
    const deps = makeDeps();
    const app = makeApp(deps);
    const event = {
      sessionId: "sess_test",
      turnId: "turn_running",
      eventId: "evt_4",
      seq: 0,
      type: "stage_transition",
      stage: "review",
      timestamp: Math.floor(Date.now() / 1000),
    };
    await post(app, "sess_test", event);
    expect(deps.session.currentTurnId).toBe("turn_running");
  });
});

describe("progress route — terminal_failure is persisted", () => {
  const failure = (overrides: Record<string, unknown> = {}) => ({
    sessionId: "sess_test",
    turnId: "turn_running",
    eventId: "evt_fail",
    seq: 0,
    type: "terminal_failure",
    timestamp: Math.floor(Date.now() / 1000),
    payload: { reason: "boom" },
    ...overrides,
  });
  const turnFailureFrames = (deps: ReturnType<typeof makeDeps>) =>
    deps.wsHub.broadcast.mock.calls.filter(([m]) => m.type === "turn_failure");

  it("writes one failed record holding the turn and its reason", async () => {
    const deps = makeDeps();
    await post(makeApp(deps), "sess_test", failure());
    expect(deps.conversationWriter.appendFailedTurn).toHaveBeenCalledTimes(1);
    expect(deps.conversationWriter.appendFailedTurn).toHaveBeenCalledWith({
      sessionId: "sess_test",
      turnId: "turn_running",
      reason: "boom",
    });
  });

  it("records the broadcast's 'unknown' when the worker sends no reason", async () => {
    const deps = makeDeps();
    await post(makeApp(deps), "sess_test", failure({ payload: undefined }));
    expect(deps.conversationWriter.appendFailedTurn).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "unknown" }),
    );
    expect(turnFailureFrames(deps)[0][0]).toMatchObject({ reason: "unknown" });
  });

  it("finishes the write before the turn_failure frame goes out", async () => {
    const deps = makeDeps();
    const order: string[] = [];
    deps.conversationWriter.appendFailedTurn.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 20));
      order.push("written");
    });
    deps.wsHub.broadcast.mockImplementation((m: { type: string }) => order.push(m.type));
    await post(makeApp(deps), "sess_test", failure());
    expect(order.indexOf("written")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("written")).toBeLessThan(order.indexOf("turn_failure"));
  });

  it("still broadcasts, releases the lock and sets waiting_input when the write throws", async () => {
    const deps = makeDeps();
    deps.conversationWriter.appendFailedTurn.mockRejectedValue(new Error("ENOSPC"));
    const res = await post(makeApp(deps), "sess_test", failure());
    expect(res.status).toBe(200);
    expect(turnFailureFrames(deps)).toHaveLength(1);
    expect(deps.session.currentTurnId).toBeNull();
    expect(deps.sessionStore.updateManaged).toHaveBeenCalledWith("sess_test", {
      status: "waiting_input",
    });
  });

  it("writes nothing for a replayed event", async () => {
    const deps = makeDeps();
    const app = makeApp(deps);
    await post(app, "sess_test", failure());
    // Re-arm the lock so only the event-id dedupe can stop the second write.
    deps.session.currentTurnId = "turn_running";
    const res = await post(app, "sess_test", failure());
    expect(await res.json()).toMatchObject({ deduped: true });
    expect(deps.conversationWriter.appendFailedTurn).toHaveBeenCalledTimes(1);
  });

  it("writes nothing for a late failure of an earlier turn", async () => {
    const deps = makeDeps({ currentTurnId: "turn_running" });
    await post(makeApp(deps), "sess_test", failure({ turnId: "turn_earlier" }));
    expect(deps.conversationWriter.appendFailedTurn).not.toHaveBeenCalled();
    expect(deps.session.currentTurnId).toBe("turn_running");
  });

  it("writes nothing for a turn that already ended in done", async () => {
    const deps = makeDeps();
    const app = makeApp(deps);
    await post(app, "sess_test", {
      ...failure({ eventId: "evt_done" }),
      type: "agent_output",
      stage: "done",
      payload: { content: "answer" },
    });
    await post(app, "sess_test", failure());
    expect(deps.conversationWriter.appendAssistantTurn).toHaveBeenCalledTimes(1);
    expect(deps.conversationWriter.appendFailedTurn).not.toHaveBeenCalled();
  });
});
