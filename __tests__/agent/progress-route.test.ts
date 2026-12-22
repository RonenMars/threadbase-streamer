// __tests__/agent/progress-route.test.ts
import crypto from "node:crypto";
import type { ProgressEvent } from "@threadbase-sh/agent-types";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { createProgressDedupeLRU } from "../../src/agent/dedupe";
import { createProgressRoutes } from "../../src/api/routes/progress.routes";
import { WaitingInputNotifier } from "../../src/services/push/waitingInputNotifier";

const SECRET = "unit-secret";

function makeDeps(
  overrides: Partial<{
    broadcastSpy: ReturnType<typeof vi.fn>;
    writeSpy: ReturnType<typeof vi.fn>;
    dedupe: ReturnType<typeof createProgressDedupeLRU>;
  }> = {},
) {
  const broadcastSpy = overrides.broadcastSpy ?? vi.fn();
  const writeSpy = overrides.writeSpy ?? vi.fn(async () => undefined);
  const dedupe = overrides.dedupe ?? createProgressDedupeLRU(64);

  const wsHub = { broadcast: broadcastSpy };
  const session: Record<string, unknown> = {
    id: "sess_t",
    status: "running",
    progressDedupeIds: dedupe,
  };
  const sessionStore = {
    getManaged: vi.fn(() => session),
    updateManaged: (_id: string, u: Record<string, unknown>) => Object.assign(session, u),
    get: () => ({ id: session.id, status: session.status }),
  };
  const conversationWriter = { appendAssistantTurn: writeSpy };
  const agentConfig = {
    enabled: true,
    webhook: { hmacSecret: SECRET, timestampSkewSeconds: 300 },
    dedupe: { perSessionCapacity: 64 },
    temporal: { address: "x", namespace: "x", taskQueue: "x" },
    conversationsDir: "",
  };

  return {
    session,
    pendingPermission: new Map<string, any>(),
    pendingPermissionKey: new Map<string, string>(),
    ptyAttachedIds: () => new Set<string>(),
    wsHub,
    sessionStore,
    conversationWriter,
    agentConfig,
    broadcastSpy,
    writeSpy,
  };
}

const nowSeconds = () => Math.floor(Date.now() / 1000);
const TS = String(nowSeconds());

/** The signed payload is `${timestamp}.${rawBody}`; the timestamp is covered. */
function sign(body: string, secret: string, ts: string = TS): string {
  return crypto.createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex");
}

function makeApp(deps: ReturnType<typeof makeDeps>) {
  const app = new Hono();
  app.route("/internal", createProgressRoutes(deps as any));
  return app;
}

function event(overrides: Partial<ProgressEvent> = {}): ProgressEvent {
  return {
    sessionId: "sess_t",
    turnId: "turn_t",
    eventId: "evt_1",
    seq: 0,
    type: "stage_transition",
    stage: "processing",
    timestamp: Math.floor(Date.now() / 1000),
    ...overrides,
  } as ProgressEvent;
}

async function post(
  app: Hono,
  body: ProgressEvent,
  sig: string,
  ts: string | null = TS,
): Promise<Response> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-progress-signature": sig,
    "x-progress-event-id": body.eventId,
  };
  if (ts !== null) headers["x-timestamp"] = ts;
  return app.request(`/internal/sessions/${body.sessionId}/progress`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

describe("progress route", () => {
  it("rejects requests with a missing signature with 401", async () => {
    const deps = makeDeps();
    const app = makeApp(deps);
    const res = await post(app, event(), "");
    expect(res.status).toBe(401);
    expect(deps.broadcastSpy).not.toHaveBeenCalled();
  });

  it("rejects requests with a bad signature with 401", async () => {
    const deps = makeDeps();
    const app = makeApp(deps);
    const body = event();
    const res = await post(app, body, "deadbeef".repeat(8));
    expect(res.status).toBe(401);
    expect(deps.broadcastSpy).not.toHaveBeenCalled();
  });

  it("accepts a valid signature and broadcasts to the WSHub", async () => {
    const deps = makeDeps();
    const app = makeApp(deps);
    const body = event({ eventId: "evt_ok" });
    const raw = JSON.stringify(body);
    const res = await post(app, body, sign(raw, SECRET));
    expect(res.status).toBe(200);
    expect(deps.broadcastSpy).toHaveBeenCalledTimes(1);
    const msg = deps.broadcastSpy.mock.calls[0][0];
    expect(msg.type).toBe("session_update");
    expect(msg.sessionId).toBe("sess_t");
    expect(msg.stage).toBe("processing");
  });

  it("rejects a missing X-Timestamp with 401, even when the signature is otherwise correct", async () => {
    const deps = makeDeps();
    const app = makeApp(deps);
    const body = event({ eventId: "evt_nots" });
    const raw = JSON.stringify(body);
    const res = await post(app, body, sign(raw, SECRET), null);
    expect(res.status).toBe(401);
    expect(deps.broadcastSpy).not.toHaveBeenCalled();
  });

  it("rejects an unparseable X-Timestamp with 401", async () => {
    const deps = makeDeps();
    const app = makeApp(deps);
    const body = event({ eventId: "evt_badts" });
    const raw = JSON.stringify(body);
    for (const ts of [
      "abc",
      "",
      "1e9",
      "-5",
      "12.5",
      `${TS}.5`,
      ` ${TS}`,
      `${TS}e0`,
      `0x${Number(TS).toString(16)}`,
    ]) {
      const res = await post(app, body, sign(raw, SECRET, ts), ts);
      expect(res.status).toBe(401);
    }
    expect(deps.broadcastSpy).not.toHaveBeenCalled();
  });

  it("rejects a stale timestamp with 401 even though its signature covers that timestamp", async () => {
    const deps = makeDeps();
    const app = makeApp(deps);
    const body = event({ eventId: "evt_stale" });
    const raw = JSON.stringify(body);
    const old = String(nowSeconds() - 301);
    const res = await post(app, body, sign(raw, SECRET, old), old);
    expect(res.status).toBe(401);
    expect(deps.broadcastSpy).not.toHaveBeenCalled();
  });

  it("rejects a timestamp too far in the future with 401", async () => {
    const deps = makeDeps();
    const app = makeApp(deps);
    const body = event({ eventId: "evt_future" });
    const raw = JSON.stringify(body);
    const ahead = String(nowSeconds() + 301);
    const res = await post(app, body, sign(raw, SECRET, ahead), ahead);
    expect(res.status).toBe(401);
  });

  it("rejects a body-only signature (no legacy fallback) with 401", async () => {
    const deps = makeDeps();
    const app = makeApp(deps);
    const body = event({ eventId: "evt_legacy" });
    const raw = JSON.stringify(body);
    const bodyOnly = crypto.createHmac("sha256", SECRET).update(raw).digest("hex");
    const res = await post(app, body, bodyOnly);
    expect(res.status).toBe(401);
    expect(deps.broadcastSpy).not.toHaveBeenCalled();
  });

  it("rejects a replay with a refreshed header: the timestamp is covered by the signature", async () => {
    const deps = makeDeps();
    const app = makeApp(deps);
    const body = event({ eventId: "evt_replay" });
    const raw = JSON.stringify(body);
    const old = String(nowSeconds() - 3600);
    const captured = sign(raw, SECRET, old);
    const res = await post(app, body, captured, TS);
    expect(res.status).toBe(401);
  });

  it("honours timestampSkewSeconds from config", async () => {
    const deps = makeDeps();
    deps.agentConfig.webhook.timestampSkewSeconds = 10;
    const app = makeApp(deps);
    const body = event({ eventId: "evt_skew" });
    const raw = JSON.stringify(body);
    const ts = String(nowSeconds() - 60);
    const res = await post(app, body, sign(raw, SECRET, ts), ts);
    expect(res.status).toBe(401);
  });

  it("dedupes a repeated eventId — second POST returns 200 deduped:true and does NOT broadcast", async () => {
    const deps = makeDeps();
    const app = makeApp(deps);
    const body = event({ eventId: "evt_dup" });
    const raw = JSON.stringify(body);
    const sig = sign(raw, SECRET);

    const r1 = await post(app, body, sig);
    expect(r1.status).toBe(200);
    expect(await r1.json()).toEqual({ ok: true });

    const r2 = await post(app, body, sig);
    expect(r2.status).toBe(200);
    expect(await r2.json()).toEqual({ ok: true, deduped: true });
    expect(deps.broadcastSpy).toHaveBeenCalledTimes(1);
  });

  it("forwards an agent_output event as an agent_output WSMessage", async () => {
    const deps = makeDeps();
    const app = makeApp(deps);
    const body = event({
      eventId: "evt_out",
      type: "agent_output",
      stage: "processing",
      payload: { content: "draft text" },
    } as Partial<ProgressEvent>);
    const res = await post(app, body, sign(JSON.stringify(body), SECRET));
    expect(res.status).toBe(200);
    const msg = deps.broadcastSpy.mock.calls[0][0];
    expect(msg.type).toBe("agent_output");
    expect(msg.content).toBe("draft text");
    expect(msg.role).toBe("worker");
  });

  it("writes the JSONL line on a FINAL agent_output (stage === 'done')", async () => {
    const deps = makeDeps();
    const app = makeApp(deps);
    const body = event({
      eventId: "evt_done",
      type: "agent_output",
      stage: "done",
      payload: { content: "the final answer", reviewerOverruled: true },
    } as Partial<ProgressEvent>);
    const res = await post(app, body, sign(JSON.stringify(body), SECRET));
    expect(res.status).toBe(200);
    expect(deps.writeSpy).toHaveBeenCalledTimes(1);
    expect(deps.writeSpy.mock.calls[0][0]).toEqual({
      sessionId: "sess_t",
      turnId: "turn_t",
      content: "the final answer",
      reviewerOverruled: true,
    });
  });

  it("forwards a terminal_failure event as a turn_failure WSMessage but does NOT write JSONL", async () => {
    const deps = makeDeps();
    const app = makeApp(deps);
    const body = event({
      eventId: "evt_fail",
      type: "terminal_failure",
      payload: { reason: "activity exhausted retries" },
    } as Partial<ProgressEvent>);
    const res = await post(app, body, sign(JSON.stringify(body), SECRET));
    expect(res.status).toBe(200);
    const msg = deps.broadcastSpy.mock.calls[0][0];
    expect(msg.type).toBe("turn_failure");
    expect(msg.reason).toBe("activity exhausted retries");
    expect(deps.writeSpy).not.toHaveBeenCalled();
  });

  it("returns 404 when the session is unknown", async () => {
    const deps = makeDeps();
    (deps.sessionStore.getManaged as any).mockReturnValueOnce(null);
    const app = makeApp(deps);
    const body = event();
    const res = await post(app, body, sign(JSON.stringify(body), SECRET));
    expect(res.status).toBe(404);
  });
});

describe("progress route: sign-off gates", () => {
  const OPEN = {
    gateId: "gate_1",
    prompt: "Release this answer?",
    options: ["Approve", "Request changes", "Stop"],
  };

  async function send(
    deps: ReturnType<typeof makeDeps>,
    eventId: string,
    over: Partial<ProgressEvent>,
  ): Promise<Response> {
    const body = event({ eventId, stage: "sign-off", ...over });
    return post(makeApp(deps), body, sign(JSON.stringify(body), SECRET));
  }

  it("gate_open broadcasts a permission card, records the gate and sets waiting_input", async () => {
    const deps = makeDeps();
    const res = await send(deps, "e1", { type: "gate_open", payload: OPEN } as any);
    expect(res.status).toBe(200);

    const card = deps.broadcastSpy.mock.calls
      .map((c) => c[0])
      .find((m: any) => m.type === "permission");
    expect(card).toEqual({
      type: "permission",
      sessionId: "sess_t",
      prompt: "Release this answer?",
      options: [
        { index: 1, label: "Approve" },
        { index: 2, label: "Request changes" },
        { index: 3, label: "Stop" },
      ],
      contentKey: expect.any(String),
      gateId: "gate_1",
    });
    expect(deps.pendingPermission.get("sess_t")).toMatchObject({
      gateId: "gate_1",
      agentTurnId: "turn_t",
    });
    expect(deps.pendingPermissionKey.get("sess_t")).toBe(card.contentKey);
    expect(deps.session.status).toBe("waiting_input");
    expect(deps.broadcastSpy.mock.calls.map((c) => c[0])).toContainEqual({
      type: "session_update",
      session: { id: "sess_t", status: "waiting_input" },
    });
  });

  it("gate_closed for the open gate cancels the card and sets running", async () => {
    const deps = makeDeps();
    await send(deps, "e1", { type: "gate_open", payload: OPEN } as any);
    deps.broadcastSpy.mockClear();
    await send(deps, "e2", {
      type: "gate_closed",
      payload: { gateId: "gate_1", optionIndex: 0, timedOut: false },
    } as any);

    const sent = deps.broadcastSpy.mock.calls.map((c) => c[0]);
    expect(sent).toContainEqual({ type: "permission_cancelled", sessionId: "sess_t" });
    expect(sent).toContainEqual({
      type: "session_update",
      session: { id: "sess_t", status: "running" },
    });
    expect(deps.pendingPermission.has("sess_t")).toBe(false);
    expect(deps.pendingPermissionKey.has("sess_t")).toBe(false);
    expect(deps.session.status).toBe("running");
  });

  it("gate_closed for an older gate leaves the open card alone", async () => {
    const deps = makeDeps();
    await send(deps, "e1", { type: "gate_open", payload: OPEN } as any);
    deps.broadcastSpy.mockClear();
    await send(deps, "e2", {
      type: "gate_closed",
      payload: { gateId: "gate_0", optionIndex: 1, timedOut: false },
    } as any);

    expect(deps.broadcastSpy).not.toHaveBeenCalled();
    expect(deps.pendingPermission.get("sess_t")?.gateId).toBe("gate_1");
    expect(deps.session.status).toBe("waiting_input");
  });

  it("never closes a card the worker did not open", async () => {
    const deps = makeDeps();
    deps.pendingPermission.set("sess_t", { options: [], gateId: "gate_1" });
    await send(deps, "e1", {
      type: "gate_closed",
      payload: { gateId: "gate_1", optionIndex: 0, timedOut: false },
    } as any);
    await send(deps, "e2", { type: "terminal_failure", payload: { reason: "x" } } as any);

    expect(deps.pendingPermission.has("sess_t")).toBe(true);
    expect(deps.broadcastSpy.mock.calls.map((c) => c[0])).not.toContainEqual(
      expect.objectContaining({ type: "permission_cancelled" }),
    );
  });

  it("a terminal_failure while a gate is open cancels the card", async () => {
    const deps = makeDeps();
    await send(deps, "e1", { type: "gate_open", payload: OPEN } as any);
    deps.broadcastSpy.mockClear();
    await send(deps, "e2", { type: "terminal_failure", payload: { reason: "cancelled" } } as any);

    expect(deps.broadcastSpy.mock.calls.map((c) => c[0])).toContainEqual({
      type: "permission_cancelled",
      sessionId: "sess_t",
    });
    expect(deps.pendingPermission.has("sess_t")).toBe(false);
  });
});

describe("progress route — a finished turn leaves the session waiting_input", () => {
  const ends = [
    ["stage done", { type: "agent_output", stage: "done", payload: { content: "answer" } }],
    ["terminal_failure", { type: "terminal_failure", payload: { reason: "boom" } }],
  ] as const;

  for (const [name, end] of ends) {
    it(`${name} of the running turn sets and broadcasts waiting_input`, async () => {
      const deps = makeDeps();
      deps.session.currentTurnId = "turn_t";
      const body = event(end as unknown as Partial<ProgressEvent>);
      await post(makeApp(deps), body, sign(JSON.stringify(body), SECRET));
      expect(deps.session.status).toBe("waiting_input");
      expect(deps.broadcastSpy).toHaveBeenCalledWith({
        type: "session_update",
        session: { id: "sess_t", status: "waiting_input" },
      });
    });

    it(`${name} of another turn leaves the status alone`, async () => {
      const deps = makeDeps();
      deps.session.currentTurnId = "turn_newer";
      const body = event(end as unknown as Partial<ProgressEvent>);
      await post(makeApp(deps), body, sign(JSON.stringify(body), SECRET));
      expect(deps.session.status).toBe("running");
    });
  }
});

describe("progress route: flow and step relay", () => {
  const FLOW = { name: "build-feature", version: 2 };
  const STEP = {
    id: "polish",
    label: { en: "Polish the draft" },
    kind: "rehearsal",
    position: 2,
    attempt: 1,
    role: "editor",
  };
  const kinds = [
    ["session_update", { type: "stage_transition", stage: "processing" }],
    ["agent_output", { type: "agent_output", stage: "processing", payload: { content: "x" } }],
    [
      "permission",
      { type: "gate_open", payload: { gateId: "g1", prompt: "Go?", options: ["Yes"] } },
    ],
    ["turn_failure", { type: "terminal_failure", payload: { reason: "boom" } }],
  ] as const;

  async function relay(deps: ReturnType<typeof makeDeps>, over: object, eventId = "e_relay") {
    const body = event({ eventId, ...over } as Partial<ProgressEvent>);
    await post(makeApp(deps), body, sign(JSON.stringify(body), SECRET));
    return deps.broadcastSpy.mock.calls.map((c) => c[0]);
  }

  for (const [frame, over] of kinds) {
    it(`forwards flow and step on ${frame}, field for field`, async () => {
      const deps = makeDeps();
      const msg = (await relay(deps, { ...over, flow: FLOW, step: STEP })).find(
        (m: any) => m.type === frame && !m.session,
      );
      expect(msg.flow).toEqual(FLOW);
      expect(msg.step).toEqual(STEP);
    });

    it(`leaves ${frame} as it was when the event names no flow or step`, async () => {
      const deps = makeDeps();
      const msg = (await relay(deps, over)).find((m: any) => m.type === frame && !m.session);
      expect(msg).toBeDefined();
      expect(msg).not.toHaveProperty("flow");
      expect(msg).not.toHaveProperty("step");
      expect(msg).not.toHaveProperty("ending");
    });
  }

  it("takes the role from the step, and today's stage mapping without one", async () => {
    const deps = makeDeps();
    const out = { type: "agent_output", stage: "review", payload: { content: "x" } };
    await relay(deps, { ...out, step: STEP }, "e_a");
    await relay(deps, out, "e_b");
    const roles = deps.broadcastSpy.mock.calls.map((c) => c[0].role);
    expect(roles).toEqual(["editor", "reviewer"]);
  });

  it("forwards the ending and keeps the latest flow, step and ending on the session", async () => {
    const deps = makeDeps();
    deps.session.currentTurnId = "turn_t";
    await relay(deps, { type: "stage_transition", flow: FLOW, step: STEP }, "e_1");
    const msgs = await relay(
      deps,
      {
        type: "agent_output",
        stage: "done",
        ending: "stopped",
        flow: FLOW,
        payload: { content: "" },
      },
      "e_2",
    );
    expect(msgs.find((m: any) => m.type === "agent_output").ending).toBe("stopped");
    expect(deps.session).toMatchObject({ flow: FLOW, step: STEP, ending: "stopped" });
    expect(deps.session.currentTurnId).toBeNull();
    expect(deps.session.status).toBe("waiting_input");
  });
});

describe("progress route: a card that needs the person sends a push", () => {
  const SECRET_WORDS = [
    "Ship the refactor?",
    "Ship it",
    "Rework it",
    "build-feature",
    "Final call",
  ];
  const GATE = {
    type: "gate_open",
    flow: { name: "build-feature" },
    step: { id: "call", label: "Final call", kind: "decision", position: 3, attempt: 1 },
    payload: { gateId: "g1", prompt: "Ship the refactor?", options: ["Ship it", "Rework it"] },
  };

  function withNotifier() {
    const send = vi.fn(async (..._args: unknown[]) => ({ attempted: 1, suppressed: 0 }));
    const notifier = new WaitingInputNotifier({ send } as any);
    const deps = Object.assign(makeDeps(), { waitingInputNotifier: () => notifier });
    return { deps, send };
  }

  async function gate(deps: object, eventId: string, over: object = {}) {
    const body = event({ eventId, ...GATE, ...over } as Partial<ProgressEvent>);
    await post(makeApp(deps as any), body, sign(JSON.stringify(body), SECRET));
  }

  const shown = (send: ReturnType<typeof vi.fn>, i: number) =>
    JSON.stringify((send.mock.calls[i][0] as any)("en", "ios", new Set(["attention-v1"])));

  const COPY = {
    decision: "needs your approval",
    question: "Paused until you answer.",
  };
  for (const intent of ["decision", "question"] as const) {
    it(`a ${intent} card sends one needs-you push, in fixed copy`, async () => {
      const { deps, send } = withNotifier();
      const payload = { ...GATE.payload, intent };
      await gate(deps, "e1", { payload });
      await gate(deps, "e1", { payload });
      await gate(deps, "e2", { payload });
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
      const text = shown(send, 0);
      expect(text).toContain('"threadId":"needs-you"');
      expect(text).toContain(COPY[intent]);
      if (intent === "question") expect(text).not.toContain("categoryId");
      for (const word of SECRET_WORDS) expect(text).not.toContain(word);
    });
  }

  it("the push goes out after the card is set, so a tap on it finds the card", async () => {
    const { deps } = withNotifier();
    const notifier = deps.waitingInputNotifier();
    const seen: unknown[] = [];
    vi.spyOn(notifier, "onPrompt").mockImplementation(async (_s, _k, open) => {
      if (open)
        seen.push([
          deps.pendingPermission.get("sess_t")?.gateId,
          deps.broadcastSpy.mock.calls.length,
        ]);
    });
    await gate(deps, "e1");
    expect(seen).toEqual([["g1", 1]]);
  });

  it("a card asked again under a new gate sends a new push", async () => {
    const { deps, send } = withNotifier();
    await gate(deps, "e1");
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    await gate(deps, "e2", { payload: { ...GATE.payload, gateId: "g2" } });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  });
});

describe("progress route: a stopped run", () => {
  it("records the turn of each event, so a stop can tell a run that has reported", async () => {
    const deps = makeDeps();
    const body = event();
    await post(makeApp(deps), body, sign(JSON.stringify(body), SECRET));
    expect(deps.session.eventTurnId).toBe("turn_t");
  });

  it("drops a late event for a turn the streamer already ended", async () => {
    const deps = makeDeps();
    Object.assign(deps.session, {
      stoppedTurnId: "turn_t",
      currentTurnId: null,
      status: "waiting_input",
    });
    const body = event({
      type: "agent_output",
      stage: "done",
      ending: "stopped",
      payload: { content: "late" },
    } as Partial<ProgressEvent>);
    const res = await post(makeApp(deps), body, sign(JSON.stringify(body), SECRET));
    expect(res.status).toBe(200);
    expect(deps.broadcastSpy).not.toHaveBeenCalled();
    expect(deps.writeSpy).not.toHaveBeenCalled();
    expect(deps.session.eventTurnId).toBeUndefined();
  });

  it("still relays a stopped run that is ending itself", async () => {
    const deps = makeDeps();
    Object.assign(deps.session, { stoppedTurnId: "turn_t", currentTurnId: "turn_t" });
    const body = event({
      type: "agent_output",
      stage: "done",
      ending: "stopped",
      payload: { content: "" },
    } as Partial<ProgressEvent>);
    await post(makeApp(deps), body, sign(JSON.stringify(body), SECRET));
    expect(deps.session.status).toBe("waiting_input");
    expect(deps.session.ending).toBe("stopped");
    expect(deps.broadcastSpy).toHaveBeenCalled();
  });
});
