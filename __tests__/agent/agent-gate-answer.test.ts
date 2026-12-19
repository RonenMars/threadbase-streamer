// POST /api/sessions/:id/permission/answer for a multi-agent sign-off gate.
// The card came from the worker (progress route, gate_open), so the answer is
// a gateAnswer signal to the turn's workflow — never keystrokes.
import type { IncomingMessage, ServerResponse } from "http";
import { Readable } from "stream";
import { describe, expect, it, vi } from "vitest";
import {
  SessionHandlers,
  type SessionHandlersDeps,
} from "../../src/api/handlers/sessions.handlers";
import { permissionGateKey } from "../../src/services/questions/detectPermissionGate";

const SESSION = "sess_a";
const GATE = {
  prompt: "Release this answer?",
  options: [
    { index: 1, label: "Approve" },
    { index: 2, label: "Request changes" },
    { index: 3, label: "Stop" },
  ],
  gateId: "gate_1",
  agentTurnId: "turn_9",
};

function harness(
  sendGateAnswer = vi.fn(async () => undefined),
  stopRun = vi.fn(async () => undefined),
) {
  const written: string[] = [];
  const session: Record<string, unknown> = {
    id: SESSION,
    status: "running",
    currentTurnId: "turn_9",
    eventTurnId: "turn_9",
    flow: { name: "default" },
  };
  const pendingPermission = new Map<string, any>([[SESSION, { ...GATE }]]);
  const deps = {
    pendingQuestions: new Map(),
    pendingQuestionKey: new Map(),
    pendingPermission,
    pendingPermissionKey: new Map([[SESSION, permissionGateKey(GATE)]]),
    sessionSubscribers: new Map(),
    sessionStore: {
      getManaged: () => session,
      updateManaged: (_id: string, u: Record<string, unknown>) => Object.assign(session, u),
      get: () => ({ id: SESSION, status: session.status }),
    },
    ptyAttachedIds: () => new Set<string>(),
    agentRuns: () => null,
    log: () => ({ info: () => {}, warn: () => {}, debug: () => {} }),
    wsHub: { broadcast: () => {}, broadcastToClients: () => {} },
    ptyManager: {
      hasSession: () => false,
      getOutputLines: async () => [],
      sendKeys: (_id: string, keys: string) => written.push(keys),
    },
    agentClient: { sendGateAnswer, stopRun },
  };
  return {
    handlers: new SessionHandlers(deps as unknown as SessionHandlersDeps),
    written,
    pendingPermission,
    sendGateAnswer,
    stopRun,
  };
}

async function cancel(h: ReturnType<typeof harness>) {
  let status = 0;
  let payload = "";
  const res = {
    writeHead: (code: number) => {
      status = code;
    },
    end: (chunk: string) => {
      payload = chunk;
    },
  } as unknown as ServerResponse;
  await h.handlers.handleCancel(SESSION, res);
  return { status, body: JSON.parse(payload) };
}

async function answer(h: ReturnType<typeof harness>, body: unknown) {
  let status = 0;
  let payload = "";
  const res = {
    writeHead: (code: number) => {
      status = code;
    },
    end: (chunk: string) => {
      payload = chunk;
    },
  } as unknown as ServerResponse;
  const req = Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as IncomingMessage;
  await h.handlers.handlePermissionAnswer(SESSION, req, res);
  return { status, body: JSON.parse(payload) };
}

describe("permission answer: agent sign-off gate", () => {
  it("signals gateAnswer to the turn and writes no keys", async () => {
    const h = harness();
    const r = await answer(h, {
      gateId: "gate_1",
      contentKey: permissionGateKey(GATE),
      optionIndex: 1,
      optionLabel: "Request changes",
    });
    expect(r).toEqual({ status: 200, body: { ok: true } });
    expect(h.sendGateAnswer).toHaveBeenCalledWith("turn_9", { gateId: "gate_1", optionIndex: 1 });
    expect(h.written).toEqual([]);
    // The worker's gate_closed retires the card, not the answer.
    expect(h.pendingPermission.has(SESSION)).toBe(true);
  });

  it("refuses an answer to another gate without signalling", async () => {
    const h = harness();
    const r = await answer(h, { gateId: "gate_0", optionIndex: 0 });
    expect(r).toEqual({ status: 409, body: { ok: false, reason: "gate_mismatch" } });
    expect(h.sendGateAnswer).not.toHaveBeenCalled();
  });

  it("refuses an option the card does not have", async () => {
    const h = harness();
    const r = await answer(h, { gateId: "gate_1", optionIndex: 3 });
    expect(r).toEqual({ status: 409, body: { ok: false, reason: "unknown_option" } });
    expect(h.sendGateAnswer).not.toHaveBeenCalled();
  });

  it("answers 503 and keeps the card when the signal fails", async () => {
    const h = harness(
      vi.fn(async () => {
        throw new Error("temporal down");
      }),
    );
    const r = await answer(h, { gateId: "gate_1", optionIndex: 0 });
    expect(r).toEqual({ status: 503, body: { ok: false, reason: "temporal down" } });
    expect(h.pendingPermission.has(SESSION)).toBe(true);
  });
});

describe("cancel: a run's open sign-off card", () => {
  it("stops the run, closes the card, and a later answer gets gate_closed", async () => {
    const h = harness();
    expect(await cancel(h)).toEqual({ status: 200, body: { ok: true } });
    expect(h.stopRun).toHaveBeenCalledWith(SESSION, "turn_9");
    expect(h.pendingPermission.has(SESSION)).toBe(false);
    const r = await answer(h, { gateId: "gate_1", optionIndex: 0 });
    expect(r).toEqual({ status: 409, body: { ok: false, reason: "gate_closed" } });
    expect(h.sendGateAnswer).not.toHaveBeenCalled();
  });

  it("leaves a card that belongs to another run open", async () => {
    const h = harness();
    h.pendingPermission.get(SESSION).agentTurnId = "turn_8";
    expect((await cancel(h)).status).toBe(200);
    expect(h.pendingPermission.has(SESSION)).toBe(true);
  });

  it("leaves the card answerable when the stop does not reach Temporal", async () => {
    const h = harness(
      undefined,
      vi.fn(async () => {
        throw new Error("temporal down");
      }),
    );
    const r = await cancel(h);
    expect(r.status).toBe(503);
    expect(r.body.code).toBe("TEMPORAL_UNAVAILABLE");
    expect(h.pendingPermission.has(SESSION)).toBe(true);
    await answer(h, { gateId: "gate_1", optionIndex: 0 });
    expect(h.sendGateAnswer).toHaveBeenCalledWith("turn_9", { gateId: "gate_1", optionIndex: 0 });
  });
});
