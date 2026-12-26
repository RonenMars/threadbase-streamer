// A multi-agent sign-off gate registered as a prompt, through a real server.
// Only the Temporal client is faked: progress events arrive as the worker sends them,
// and sendGateAnswer is the spy the answer routes must reach.
import crypto from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { sendGateAnswer, getRunState } = vi.hoisted(() => ({
  sendGateAnswer: vi.fn(async (_turnId: string, _payload: unknown) => undefined),
  getRunState: vi.fn(async (_turnId: string): Promise<any> => {
    throw new Error("not set");
  }),
}));

vi.mock("../../src/agent/agent-client", () => ({
  createAgentClient: () => ({
    startSession: async () => "wf",
    sendUserInput: async () => undefined,
    sendGateAnswer,
    endSession: async () => undefined,
    getSessionStage: async () => "done",
    getRunState,
    getAttemptOutput: async () => "the diff",
  }),
}));
vi.mock("../../src/process-discovery", () => ({
  discoverClaudeProcesses: vi.fn().mockReturnValue([]),
}));

import { StreamerServer } from "../../src/server";

const API_KEY = "tb_test_key_agent_signoff";
const SECRET = "signoff-secret";
const OPTIONS = ["Approve", "Request changes", "Stop"];

describe("multi-agent sign-off gates as prompts", () => {
  let server: StreamerServer;
  let baseUrl: string;
  let tmpBase: string;
  let registry: any;
  let broadcast: ReturnType<typeof vi.spyOn>;

  const api = async (path: string, body?: object) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method: body ? "POST" : "GET",
      headers: { Authorization: `Bearer ${API_KEY}`, "content-type": "application/json" },
      ...(body && { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: (await res.json()) as any };
  };

  let seq = 0;
  /** Posts one signed progress event; `eventId` may be pinned to replay one. */
  const progress = async (sessionId: string, turnId: string, fields: object, eventId?: string) => {
    const timestamp = Math.floor(Date.now() / 1000);
    const raw = JSON.stringify({
      sessionId,
      turnId,
      eventId: eventId ?? `evt_${++seq}`,
      seq: ++seq,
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
    return res.json() as Promise<any>;
  };

  const gateOpen = (gateId: string) => ({
    type: "gate_open",
    stage: "sign-off",
    payload: { gateId, prompt: "Release this answer?", options: OPTIONS },
  });
  const gateClosed = (gateId: string, timedOut = false) => ({
    type: "gate_closed",
    stage: "sign-off",
    payload: { gateId, optionIndex: 0, timedOut },
  });

  /** A started session with one running turn. */
  const startTurn = async (): Promise<{ id: string; turnId: string }> => {
    const started = await api("/api/sessions/start", { flow: "default" });
    expect(started.status).toBeLessThan(300);
    const id: string = started.body.sessionId ?? started.body.id;
    const input = await api(`/api/sessions/${id}/input`, { text: "question" });
    expect(input.status).toBe(202);
    return { id, turnId: input.body.turnId };
  };

  const pendingPrompts = async (id: string) => {
    const list = await api("/api/sessions?limit=200");
    return list.body.sessions.find((s: any) => s.id === id)?.pendingPrompts ?? [];
  };

  /** A contract answer choosing the option at `position` (0-based). */
  const contractAnswer = (id: string, prompt: any, position: number, key = crypto.randomUUID()) =>
    api(`/api/sessions/${id}/prompt/answer`, {
      promptId: prompt.promptId,
      revision: prompt.revision,
      responses: [
        {
          questionId: prompt.questions[0].questionId,
          optionIds: [prompt.questions[0].options[position].optionId],
        },
      ],
      idempotencyKey: key,
    });

  const legacyAnswer = (id: string, gateId: string, optionIndex: number) =>
    api(`/api/sessions/${id}/permission/answer`, { gateId, optionIndex });

  const openPrompt = async (id: string) => {
    const [prompt] = await pendingPrompts(id);
    expect(prompt).toBeDefined();
    return prompt;
  };

  beforeAll(async () => {
    tmpBase = mkdtempSync(join(tmpdir(), "threadbase-agent-signoff-"));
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
    await server.listen(0, { awaitReady: true });
    baseUrl = `http://localhost:${server.port}`;
    registry = (server as any).promptRegistry;
    // Every test starts its own session; the per-IP start limit is not under test.
    (server as any).checkSessionStartRateLimit = () => true;
  });

  afterAll(async () => {
    await server.close();
    vi.unstubAllEnvs();
    rmSync(tmpBase, { recursive: true, force: true });
  });

  beforeEach(() => {
    sendGateAnswer.mockReset();
    sendGateAnswer.mockImplementation(async () => undefined);
    broadcast?.mockRestore();
    broadcast = vi.spyOn((server as any).wsHub, "broadcast");
  });

  it("gate_open registers one prompt in pendingPrompts and the snapshot, and still sends the legacy card", async () => {
    const { id, turnId } = await startTurn();
    await progress(id, turnId, gateOpen("gate_1"));

    const prompts = await pendingPrompts(id);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toMatchObject({
      sessionId: id,
      intent: "approval",
      state: "open",
      message: "Release this answer?",
      expiresAt: null,
      provenance: { source: "provider", confidence: "authoritative" },
    });
    expect(prompts[0].questions[0].options.map((o: any) => o.label)).toEqual(OPTIONS);
    expect(registry.snapshot(id).prompts.map((p: any) => p.promptId)).toEqual([
      prompts[0].promptId,
    ]);

    // The legacy frame keeps its exact shape: no promptId leaks into it.
    const cards = broadcast.mock.calls.map((c) => c[0]).filter((m: any) => m.type === "permission");
    expect(cards).toEqual([
      {
        type: "permission",
        sessionId: id,
        prompt: "Release this answer?",
        options: OPTIONS.map((label, i) => ({ index: i + 1, label })),
        contentKey: expect.any(String),
        gateId: "gate_1",
      },
    ]);
  });

  it("a card only the run route saw is registered and its answer reaches the run", async () => {
    const { id, turnId } = await startTurn();
    getRunState.mockResolvedValueOnce({
      flow: { name: "default", version: "1" },
      steps: [{ id: "review", kind: "decision" }],
      attempts: [],
      overruled: [],
      card: {
        step: "review",
        attempt: 1,
        gateId: "gate_9",
        question: "Ship it?",
        options: OPTIONS,
      },
    });

    const run = await api(`/api/sessions/${id}/run`);
    expect(run.status).toBe(200);
    expect(run.body.run).toMatchObject({ turnId, stale: false, card: { gateId: "gate_9" } });
    expect(getRunState).toHaveBeenCalledWith(turnId);

    const res = await contractAnswer(id, await openPrompt(id), 1);
    expect(res.status).toBe(200);
    expect(sendGateAnswer).toHaveBeenCalledWith(turnId, { gateId: "gate_9", optionIndex: 1 });

    const attempt = await api(`/api/sessions/${id}/run/attempts/review/1`);
    expect(attempt).toEqual({
      status: 200,
      body: { turnId, step: "review", attempt: 1, output: "the diff" },
    });
  });

  it("prompt/answer signals the gate answer and ends the prompt resolved", async () => {
    const { id, turnId } = await startTurn();
    await progress(id, turnId, gateOpen("gate_1"));
    const prompt = await openPrompt(id);

    const res = await contractAnswer(id, prompt, 1);
    expect(res.status).toBe(200);
    expect(sendGateAnswer).toHaveBeenCalledTimes(1);
    expect(sendGateAnswer).toHaveBeenCalledWith(turnId, { gateId: "gate_1", optionIndex: 1 });
    expect(registry.get(prompt.promptId)).toMatchObject({
      state: "resolved",
      terminalReason: "answered",
    });
    expect(await pendingPrompts(id)).toEqual([]);
  });

  describe("agent questions", () => {
    const ask = (id: string, turnId: string, suggestions: string[]) =>
      progress(id, turnId, {
        type: "gate_open",
        stage: "processing",
        payload: {
          gateId: "ask",
          intent: "question",
          prompt: "Which database?",
          options: [...suggestions, "Stop the run"],
        },
      });

    it("accepts free text without treating Stop as a suggestion", async () => {
      const { id, turnId } = await startTurn();
      await ask(id, turnId, ["SQLite"]);
      const prompt = await openPrompt(id);
      expect(prompt.intent).toBe("question");
      expect(prompt.questions[0]).toMatchObject({
        inputMode: "single",
        allowOther: true,
        options: [{ label: "SQLite" }],
      });
      const res = await api(`/api/sessions/${id}/prompt/answer`, {
        promptId: prompt.promptId,
        revision: prompt.revision,
        responses: [{ questionId: prompt.questions[0].questionId, text: "Postgres" }],
        idempotencyKey: crypto.randomUUID(),
      });
      expect(res.status).toBe(200);
      expect(sendGateAnswer).toHaveBeenCalledWith(turnId, {
        gateId: "ask",
        optionIndex: -1,
        text: "Postgres",
      });
    });

    it("restores the question on readback and sends the suggested answer by index", async () => {
      const { id, turnId } = await startTurn();
      getRunState.mockResolvedValueOnce({
        flow: { name: "default" },
        steps: [{ id: "dev", kind: "agent" }],
        attempts: [],
        overruled: [],
        card: {
          step: "dev",
          attempt: 1,
          gateId: "ask",
          intent: "question",
          question: "Which database?",
          options: ["SQLite", "Postgres", "Stop the run"],
        },
      });
      expect((await api(`/api/sessions/${id}/run`)).status).toBe(200);
      const prompt = await openPrompt(id);
      expect(prompt.intent).toBe("question");
      expect((await contractAnswer(id, prompt, 1)).status).toBe(200);
      expect(sendGateAnswer).toHaveBeenCalledWith(turnId, { gateId: "ask", optionIndex: 1 });
    });

    it.each([{ suggestions: [] }, { suggestions: ["SQLite"] }])(
      "legacy Stop with $suggestions",
      async ({ suggestions }) => {
        const { id, turnId } = await startTurn();
        await ask(id, turnId, suggestions);
        const card = broadcast.mock.calls.map((c) => c[0]).find((m) => m.type === "permission");
        expect(card.options.map((o: { label: string }) => o.label)).toEqual([
          ...suggestions,
          "Stop",
        ]);
        const prompt = await openPrompt(id);
        expect(prompt.questions[0].inputMode).toBe(suggestions.length ? "single" : "text");
        expect((await legacyAnswer(id, "ask", suggestions.length)).status).toBe(200);
        expect(sendGateAnswer).toHaveBeenCalledWith(turnId, {
          gateId: "ask",
          optionIndex: suggestions.length,
        });
      },
    );
  });

  describe("a note beside an option that tries again (KTD17)", () => {
    // "Request changes" sends the work back, so it takes a note; Approve and Stop do not.
    const notedGate = (gateId: string) => ({
      ...gateOpen(gateId),
      payload: { ...gateOpen(gateId).payload, noteOptions: [1] },
    });
    const noted = (id: string, prompt: any, response: object) =>
      api(`/api/sessions/${id}/prompt/answer`, {
        promptId: prompt.promptId,
        revision: prompt.revision,
        responses: [{ questionId: prompt.questions[0].questionId, ...response }],
        idempotencyKey: crypto.randomUUID(),
      });

    it("marks the option on the prompt and on the legacy card", async () => {
      const { id, turnId } = await startTurn();
      broadcast.mockClear();
      await progress(id, turnId, notedGate("gate_1"));

      const prompt = await openPrompt(id);
      expect(prompt.questions[0].options.map((o: any) => o.acceptsNote ?? false)).toEqual([
        false,
        true,
        false,
      ]);
      const card = broadcast.mock.calls.map((c) => c[0]).find((m: any) => m.type === "permission");
      expect(card.options).toEqual([
        { index: 1, label: "Approve" },
        { index: 2, label: "Request changes", acceptsNote: true },
        { index: 3, label: "Stop" },
      ]);
    });

    it("AE10: Request changes with the note 'shorter' reaches the orchestrator as its index and the text", async () => {
      const { id, turnId } = await startTurn();
      await progress(id, turnId, notedGate("gate_1"));
      const prompt = await openPrompt(id);

      const res = await noted(id, prompt, {
        optionIds: [prompt.questions[0].options[1].optionId],
        text: "shorter",
      });
      expect(res.status).toBe(200);
      expect(sendGateAnswer).toHaveBeenCalledWith(turnId, {
        gateId: "gate_1",
        optionIndex: 1,
        text: "shorter",
      });
    });

    it("the legacy route forwards the note too", async () => {
      const { id, turnId } = await startTurn();
      await progress(id, turnId, notedGate("gate_1"));

      const res = await api(`/api/sessions/${id}/permission/answer`, {
        gateId: "gate_1",
        optionIndex: 1,
        text: "shorter",
      });
      expect(res).toEqual({ status: 200, body: { ok: true } });
      expect(sendGateAnswer).toHaveBeenCalledWith(turnId, {
        gateId: "gate_1",
        optionIndex: 1,
        text: "shorter",
      });
    });

    it("refuses a note with Approve or Stop on both routes, and sends nothing", async () => {
      const { id, turnId } = await startTurn();
      await progress(id, turnId, notedGate("gate_1"));
      const prompt = await openPrompt(id);

      for (const position of [0, 2]) {
        const contract = await noted(id, prompt, {
          optionIds: [prompt.questions[0].options[position].optionId],
          text: "shorter",
        });
        expect(contract.status).toBe(400);
        expect(contract.body).toMatchObject({ ok: false, code: "note_not_accepted" });
        const legacy = await api(`/api/sessions/${id}/permission/answer`, {
          gateId: "gate_1",
          optionIndex: position,
          text: "shorter",
        });
        expect(legacy).toEqual({ status: 400, body: { ok: false, reason: "note_not_accepted" } });
      }
      expect(sendGateAnswer).not.toHaveBeenCalled();
      expect(registry.get(prompt.promptId).state).toBe("open");
    });

    it("refuses text alone on a decision (R6)", async () => {
      const { id, turnId } = await startTurn();
      await progress(id, turnId, notedGate("gate_1"));
      const prompt = await openPrompt(id);

      const res = await noted(id, prompt, { text: "shorter" });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ ok: false, code: "incomplete_answer" });
      expect(sendGateAnswer).not.toHaveBeenCalled();
    });

    it("an answer from a notification action, which carries no text, still works", async () => {
      const { id, turnId } = await startTurn();
      await progress(id, turnId, notedGate("gate_1"));

      const res = await legacyAnswer(id, "gate_1", 1);
      expect(res).toEqual({ status: 200, body: { ok: true } });
      expect(sendGateAnswer).toHaveBeenCalledWith(turnId, { gateId: "gate_1", optionIndex: 1 });
    });
  });

  it("a failed signal leaves the prompt open, and a retry can still answer it", async () => {
    const { id, turnId } = await startTurn();
    await progress(id, turnId, gateOpen("gate_1"));
    const prompt = await openPrompt(id);

    sendGateAnswer.mockImplementationOnce(async () => {
      throw new Error("temporal down");
    });
    const failed = await contractAnswer(id, prompt, 0);
    expect(failed.status).toBe(502);
    expect(failed.body).toMatchObject({ ok: false, code: "provider_error" });
    expect(registry.get(prompt.promptId).state).toBe("open");

    const retried = await contractAnswer(id, prompt, 0);
    expect(retried.status).toBe(200);
    expect(sendGateAnswer).toHaveBeenLastCalledWith(turnId, { gateId: "gate_1", optionIndex: 0 });
  });

  it("the legacy route ends the prompt resolved, and the contract route then refuses a second answer", async () => {
    const { id, turnId } = await startTurn();
    await progress(id, turnId, gateOpen("gate_1"));
    const prompt = await openPrompt(id);

    const legacy = await legacyAnswer(id, "gate_1", 2);
    expect(legacy).toEqual({ status: 200, body: { ok: true } });
    expect(sendGateAnswer).toHaveBeenCalledWith(turnId, { gateId: "gate_1", optionIndex: 2 });
    expect(registry.get(prompt.promptId)).toMatchObject({
      state: "resolved",
      terminalReason: "answered_legacy",
    });

    const second = await contractAnswer(id, prompt, 0);
    expect(second.status).toBe(409);
    expect(second.body).toMatchObject({ ok: false, code: "already_resolved" });
    expect(sendGateAnswer).toHaveBeenCalledTimes(1);
  });

  it("after a contract answer, a second contract answer is refused and the legacy route keeps its behaviour", async () => {
    const { id, turnId } = await startTurn();
    await progress(id, turnId, gateOpen("gate_1"));
    const prompt = await openPrompt(id);

    expect((await contractAnswer(id, prompt, 0)).status).toBe(200);
    const again = await contractAnswer(id, prompt, 1);
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ code: "already_resolved" });

    // Unchanged legacy route: it still forwards to the worker, which owns the
    // gate. The registry record stays resolved by the first answer.
    expect(await legacyAnswer(id, "gate_1", 1)).toEqual({ status: 200, body: { ok: true } });
    expect(registry.get(prompt.promptId)).toMatchObject({
      state: "resolved",
      terminalReason: "answered",
    });
  });

  it("gate_closed ends the prompt resolved, or expired when the worker timed it out", async () => {
    const a = await startTurn();
    await progress(a.id, a.turnId, gateOpen("gate_1"));
    const answered = await openPrompt(a.id);
    await progress(a.id, a.turnId, gateClosed("gate_1"));
    expect(registry.get(answered.promptId)).toMatchObject({
      state: "resolved",
      terminalReason: "gate_closed",
    });

    const b = await startTurn();
    await progress(b.id, b.turnId, gateOpen("gate_1"));
    const timedOut = await openPrompt(b.id);
    await progress(b.id, b.turnId, gateClosed("gate_1", true));
    expect(registry.get(timedOut.promptId)).toMatchObject({
      state: "expired",
      terminalReason: "gate_timeout",
    });
  });

  it("gate_closed for an older gate leaves the open prompt alone", async () => {
    const { id, turnId } = await startTurn();
    await progress(id, turnId, gateOpen("gate_2"));
    const prompt = await openPrompt(id);
    await progress(id, turnId, gateClosed("gate_1"));
    expect(registry.get(prompt.promptId).state).toBe("open");
  });

  it("terminal_failure cancels the prompt", async () => {
    const { id, turnId } = await startTurn();
    await progress(id, turnId, gateOpen("gate_1"));
    const prompt = await openPrompt(id);
    await progress(id, turnId, { type: "terminal_failure", payload: { reason: "boom" } });
    expect(registry.get(prompt.promptId)).toMatchObject({
      state: "cancelled",
      terminalReason: "turn_failed",
    });
  });

  it("a finished turn cancels a prompt its gate never closed", async () => {
    const { id, turnId } = await startTurn();
    await progress(id, turnId, gateOpen("gate_1"));
    const prompt = await openPrompt(id);
    await progress(id, turnId, {
      type: "agent_output",
      stage: "done",
      payload: { content: "answer" },
    });
    expect(registry.get(prompt.promptId)).toMatchObject({
      state: "cancelled",
      terminalReason: "turn_done",
    });
  });

  it("rework replaces the prompt, and an answer to the old one is refused without a signal", async () => {
    const { id, turnId } = await startTurn();
    await progress(id, turnId, gateOpen("gate_1"));
    const first = await openPrompt(id);
    await progress(id, turnId, gateOpen("gate_2"));

    expect(registry.get(first.promptId)).toMatchObject({
      state: "cancelled",
      terminalReason: "replaced",
    });
    const prompts = await pendingPrompts(id);
    expect(prompts).toHaveLength(1);
    expect(prompts[0].promptId).not.toBe(first.promptId);

    const stale = await contractAnswer(id, first, 0);
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ ok: false, code: "prompt_cancelled" });
    expect(sendGateAnswer).not.toHaveBeenCalled();

    expect((await contractAnswer(id, prompts[0], 0)).status).toBe(200);
    expect(sendGateAnswer).toHaveBeenCalledWith(turnId, { gateId: "gate_2", optionIndex: 0 });
  });

  it("a replayed gate_open opens no second prompt", async () => {
    const { id, turnId } = await startTurn();
    await progress(id, turnId, gateOpen("gate_1"), "evt_replayed");
    const first = await openPrompt(id);

    expect(await progress(id, turnId, gateOpen("gate_1"), "evt_replayed")).toMatchObject({
      deduped: true,
    });
    // A re-sent event under a new id names the same gate: still one prompt.
    await progress(id, turnId, gateOpen("gate_1"));

    const prompts = await pendingPrompts(id);
    expect(prompts.map((p: any) => p.promptId)).toEqual([first.promptId]);
    expect(registry.get(first.promptId).state).toBe("open");
  });

  it("stop cancels the open prompt", async () => {
    const { id, turnId } = await startTurn();
    await progress(id, turnId, gateOpen("gate_1"));
    const prompt = await openPrompt(id);
    expect((await api(`/api/sessions/${id}/stop`, {})).status).toBe(200);
    expect(registry.get(prompt.promptId)).toMatchObject({
      state: "cancelled",
      terminalReason: "session_stopped",
    });
  });

  it("a registry that throws blocks neither the gate, the legacy answer nor the lock release", async () => {
    const { id, turnId } = await startTurn();
    const open = vi.spyOn(registry, "open").mockImplementation(() => {
      throw new Error("registry down");
    });
    const transition = vi.spyOn(registry, "transition").mockImplementation(() => {
      throw new Error("registry down");
    });
    try {
      await progress(id, turnId, gateOpen("gate_1"));
      expect(open).toHaveBeenCalled();
      expect(broadcast.mock.calls.map((c) => c[0])).toContainEqual(
        expect.objectContaining({ type: "permission", gateId: "gate_1" }),
      );
      expect((await api(`/api/sessions/${id}`)).body.status).toBe("waiting_input");

      expect(await legacyAnswer(id, "gate_1", 0)).toEqual({ status: 200, body: { ok: true } });
      expect(sendGateAnswer).toHaveBeenCalledWith(turnId, { gateId: "gate_1", optionIndex: 0 });

      await progress(id, turnId, gateClosed("gate_1"));
      expect(broadcast.mock.calls.map((c) => c[0])).toContainEqual({
        type: "permission_cancelled",
        sessionId: id,
      });
      await progress(id, turnId, { type: "terminal_failure", payload: { reason: "boom" } });
      expect((await api(`/api/sessions/${id}`)).body.status).toBe("waiting_input");
      // The lock is free: the next turn is accepted.
      expect((await api(`/api/sessions/${id}/input`, { text: "next" })).status).toBe(202);
    } finally {
      open.mockRestore();
      transition.mockRestore();
    }
  });

  it("a registry that throws on a recorded prompt still lets the legacy answer and stop succeed", async () => {
    const { id, turnId } = await startTurn();
    await progress(id, turnId, gateOpen("gate_1"));
    await openPrompt(id);
    const transition = vi.spyOn(registry, "transition").mockImplementation(() => {
      throw new Error("registry down");
    });
    const invalidate = vi.spyOn(registry, "invalidateSession").mockImplementation(() => {
      throw new Error("registry down");
    });
    try {
      expect(await legacyAnswer(id, "gate_1", 0)).toEqual({ status: 200, body: { ok: true } });
      await progress(id, turnId, gateClosed("gate_1"));
      expect((await api(`/api/sessions/${id}/stop`, {})).status).toBe(200);
      expect((await api(`/api/sessions/${id}`)).body.status).toBe("idle");
    } finally {
      transition.mockRestore();
      invalidate.mockRestore();
    }
  });
});

describe("signoffAnswerAdapter", () => {
  const prompt = {
    promptId: "p_old",
    questions: [{ questionId: "q", options: [{ optionId: "o0" }, { optionId: "o1" }] }],
  } as any;
  const answer = { responses: [{ questionId: "q", optionIds: ["o1"] }] } as any;

  it("refuses a prompt that is no longer the pending gate's, without a signal", async () => {
    const { signoffAnswerAdapter } = await import("../../src/agent/signoff-prompt");
    const send = vi.fn(async () => undefined);
    const pending = new Map<string, any>([
      [
        "s",
        {
          gateId: "gate_2",
          agentTurnId: "t",
          promptId: "p_new",
          options: [
            { index: 1, label: "A" },
            { index: 2, label: "B" },
          ],
        },
      ],
    ]);
    const result = await signoffAnswerAdapter("s", pending, { sendGateAnswer: send })({
      prompt,
      answer,
    });
    expect(result).toMatchObject({ ok: false, code: "prompt_unavailable" });
    expect(send).not.toHaveBeenCalled();

    pending.get("s").promptId = "p_old";
    expect(
      await signoffAnswerAdapter("s", pending, { sendGateAnswer: send })({ prompt, answer }),
    ).toEqual({ ok: true });
    expect(send).toHaveBeenCalledWith("t", { gateId: "gate_2", optionIndex: 1 });
  });
});
