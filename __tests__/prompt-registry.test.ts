import type { PromptAnswer } from "../src/schemas/prompt.schema";
import {
  type PromptAnswerAdapter,
  type PromptDraft,
  PromptRegistry,
} from "../src/services/prompts/promptRegistry";

function ids(): () => string {
  const values = [
    "prompt-1",
    "question-1",
    "option-a",
    "option-b",
    "prompt-2",
    "question-2",
    "option-c",
    "option-d",
  ];
  return () => values.shift() ?? "extra-id";
}

function draft(message = "Choose one"): PromptDraft {
  return {
    sessionId: "session-1",
    intent: "question",
    message,
    questions: [
      {
        text: message,
        header: "Choice",
        inputMode: "single",
        options: [{ label: "A" }, { label: "B" }],
        allowOther: false,
        secret: "unknown",
      },
    ],
    answerRequirement: "unknown",
    expiresAt: null,
    provenance: { source: "screen", confidence: "inferred" },
  };
}

function answer(
  promptId: string,
  revision: number,
  idempotencyKey: string,
  optionId = "option-a",
): PromptAnswer {
  return {
    promptId,
    revision,
    responses: [{ questionId: "question-1", optionIds: [optionId] }],
    idempotencyKey,
  };
}

describe("PromptRegistry lifecycle", () => {
  it("expires an unanswered prompt at its scheduled deadline", async () => {
    vi.useFakeTimers();
    vi.setSystemTime("2026-08-26T12:00:00.000Z");
    try {
      const events: Array<{ revision: number; state: string }> = [];
      const registry = new PromptRegistry({
        createId: ids(),
        emit: (event) =>
          events.push({ revision: event.prompt.revision, state: event.prompt.state }),
      });
      const opened = registry.open({
        ...draft(),
        expiresAt: "2026-08-26T12:00:00.100Z",
      });

      await vi.advanceTimersByTimeAsync(100);

      expect(registry.get(opened.promptId)).toMatchObject({ revision: 2, state: "expired" });
      expect(events).toEqual([
        { revision: 1, state: "open" },
        { revision: 2, state: "expired" },
      ]);
      registry.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("openPrompts sweeps, so a prompt past its deadline is gone before its timer fires", () => {
    vi.useFakeTimers();
    vi.setSystemTime("2026-08-26T12:00:00.000Z");
    try {
      const registry = new PromptRegistry({ createId: ids() });
      const opened = registry.open({ ...draft(), expiresAt: "2026-08-26T12:00:00.100Z" });
      expect(registry.openPrompts(opened.sessionId).map((p) => p.promptId)).toEqual([
        opened.promptId,
      ]);

      // Moves the clock without firing timers, unlike advanceTimersByTime.
      vi.setSystemTime("2026-08-26T12:00:01.000Z");

      expect(registry.openPrompts(opened.sessionId)).toEqual([]);
      registry.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reschedules expiration when an update changes the deadline", async () => {
    vi.useFakeTimers();
    vi.setSystemTime("2026-08-26T12:00:00.000Z");
    try {
      const registry = new PromptRegistry({ createId: ids() });
      const opened = registry.open({
        ...draft(),
        expiresAt: "2026-08-26T12:00:00.100Z",
      });
      await vi.advanceTimersByTimeAsync(50);
      registry.update(opened.promptId, {
        ...draft(),
        expiresAt: "2026-08-26T12:00:00.200Z",
      });

      await vi.advanceTimersByTimeAsync(50);
      expect(registry.get(opened.promptId)?.state).toBe("updated");
      await vi.advanceTimersByTimeAsync(100);

      expect(registry.get(opened.promptId)?.state).toBe("expired");
      registry.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not update a prompt whose prior deadline already elapsed", () => {
    vi.useFakeTimers();
    vi.setSystemTime("2026-08-26T12:00:00.000Z");
    try {
      const registry = new PromptRegistry({ createId: ids() });
      const opened = registry.open({
        ...draft(),
        expiresAt: "2026-08-26T12:00:00.100Z",
      });
      vi.setSystemTime("2026-08-26T12:00:00.101Z");

      expect(() =>
        registry.update(opened.promptId, {
          ...draft(),
          expiresAt: "2026-08-26T12:00:01.000Z",
        }),
      ).toThrow(/terminal prompt/);
      expect(registry.get(opened.promptId)?.state).toBe("expired");
      registry.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("re-arms deadlines longer than one runtime timeout", async () => {
    vi.useFakeTimers();
    vi.setSystemTime("2026-08-26T12:00:00.000Z");
    try {
      const registry = new PromptRegistry({ createId: ids() });
      const opened = registry.open({
        ...draft(),
        expiresAt: "2026-09-26T12:00:00.000Z",
      });

      await vi.advanceTimersByTimeAsync(24 * 24 * 60 * 60 * 1000);
      expect(registry.get(opened.promptId)?.state).toBe("open");
      await vi.advanceTimersByTimeAsync(7 * 24 * 60 * 60 * 1000);

      expect(registry.get(opened.promptId)?.state).toBe("expired");
      registry.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("expires overdue prompts during snapshot access before a delayed timer runs", () => {
    vi.useFakeTimers();
    vi.setSystemTime("2026-08-26T12:00:00.000Z");
    try {
      const registry = new PromptRegistry({ createId: ids() });
      registry.open({ ...draft(), expiresAt: "2026-08-26T12:00:00.100Z" });

      vi.setSystemTime("2026-08-26T12:00:00.101Z");

      expect(registry.snapshot("session-1").prompts[0]).toMatchObject({
        revision: 2,
        state: "expired",
      });
      registry.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects a draft that cannot produce a valid public prompt", () => {
    const registry = new PromptRegistry({ createId: ids() });

    expect(() =>
      registry.open({
        ...draft(),
        questions: [{ ...draft().questions[0], options: [] }],
      }),
    ).toThrow(/select questions require options/);
    expect(registry.snapshot("session-1").prompts).toEqual([]);
  });

  it("keeps multiple prompts and emits monotonic per-session sequence numbers", () => {
    const events: Array<{ sequence: number; promptId: string }> = [];
    const registry = new PromptRegistry({
      createId: ids(),
      emit: (event) => events.push({ sequence: event.sequence, promptId: event.prompt.promptId }),
    });

    const first = registry.open(draft("First"));
    const second = registry.open(draft("Second"));
    const snapshot = registry.snapshot("session-1");

    expect(first.promptId).toBe("prompt-1");
    expect(second.promptId).toBe("prompt-2");
    expect(snapshot.sequence).toBe(2);
    expect(snapshot.prompts.map((prompt) => prompt.promptId)).toEqual(["prompt-1", "prompt-2"]);
    expect(events).toEqual([
      { sequence: 1, promptId: "prompt-1" },
      { sequence: 2, promptId: "prompt-2" },
    ]);
  });

  it("preserves opaque ids and increments revision on a meaningful update", () => {
    const registry = new PromptRegistry({ createId: ids() });
    const opened = registry.open(draft());
    const updated = registry.update(opened.promptId, {
      ...draft(),
      detail: "Authoritative transcript detail",
      provenance: { source: "transcript", confidence: "authoritative" },
    });

    expect(updated.state).toBe("updated");
    expect(updated.revision).toBe(2);
    expect(updated.promptId).toBe(opened.promptId);
    expect(updated.questions[0].questionId).toBe(opened.questions[0].questionId);
    expect(updated.questions[0].options.map((option) => option.optionId)).toEqual(
      opened.questions[0].options.map((option) => option.optionId),
    );
    expect(registry.snapshot("session-1").sequence).toBe(2);
  });

  it("rejects an invalid update without changing the current prompt", () => {
    const registry = new PromptRegistry({ createId: ids() });
    const opened = registry.open(draft());

    expect(() => registry.update(opened.promptId, draft("   "))).toThrow(
      /prompt requires a meaningful title, message, or detail|Too small/,
    );
    expect(registry.get(opened.promptId)).toEqual(opened);
    expect(registry.snapshot("session-1").sequence).toBe(1);
  });

  it("makes terminal states immutable", () => {
    const registry = new PromptRegistry({ createId: ids() });
    const opened = registry.open(draft());
    const cancelled = registry.transition(opened.promptId, "cancelled", "provider_closed");

    expect(cancelled.state).toBe("cancelled");
    expect(cancelled.revision).toBe(2);
    expect(() => registry.transition(opened.promptId, "resolved", "answered")).toThrow(
      /terminal prompt/,
    );
  });

  it("mints a fresh id when a replayed occurrence id is held by a terminal record", () => {
    const registry = new PromptRegistry({ createId: ids() });
    registry.open(draft(), undefined, "host-occurrence");
    registry.transition("host-occurrence", "cancelled", "provider_closed");

    const reopened = registry.open(draft(), undefined, "host-occurrence");

    expect(reopened.promptId).not.toBe("host-occurrence");
    expect(reopened.state).toBe("open");
    // The replaced record stays readable under the id the host still uses.
    expect(registry.get("host-occurrence")?.state).toBe("cancelled");
  });

  it("still rejects a duplicate id held by an actionable prompt", () => {
    const registry = new PromptRegistry({ createId: ids() });
    registry.open(draft(), undefined, "host-occurrence");

    expect(() => registry.open(draft(), undefined, "host-occurrence")).toThrow(
      /Prompt id already exists/,
    );
  });

  it("prunes retained terminal prompts after the configured window", () => {
    let now = 1_000;
    const registry = new PromptRegistry({
      createId: ids(),
      now: () => now,
      terminalRetentionMs: 100,
    });
    const opened = registry.open(draft());
    registry.transition(opened.promptId, "unavailable", "session_ended");

    now = 1_101;

    expect(registry.snapshot("session-1").prompts).toEqual([]);
  });
});

describe("PromptRegistry atomic answers", () => {
  it("expires a prompt at its deadline before validating or invoking the adapter", async () => {
    let now = Date.parse("2026-08-26T12:00:00.000Z") - 1;
    let writes = 0;
    const events: Array<{ revision: number; state: string }> = [];
    const registry = new PromptRegistry({
      createId: ids(),
      now: () => now,
      emit: (event) => events.push({ revision: event.prompt.revision, state: event.prompt.state }),
    });
    const opened = registry.open(
      { ...draft(), expiresAt: "2026-08-26T12:00:00.000Z" },
      async () => {
        writes += 1;
        return { ok: true };
      },
    );
    now += 1;

    const result = await registry.answer("session-1", {
      ...answer(opened.promptId, opened.revision, "expired"),
      responses: [],
    });

    expect(result).toEqual({ ok: false, code: "prompt_expired" });
    expect(writes).toBe(0);
    expect(registry.get(opened.promptId)).toMatchObject({
      revision: 2,
      state: "expired",
    });
    expect(events).toEqual([
      { revision: 1, state: "open" },
      { revision: 2, state: "expired" },
    ]);
  });

  it("rejects a stale revision before calling the provider adapter", async () => {
    let writes = 0;
    const adapter: PromptAnswerAdapter = async () => {
      writes += 1;
      return { ok: true };
    };
    const registry = new PromptRegistry({ createId: ids() });
    const opened = registry.open(draft(), adapter);
    registry.update(opened.promptId, draft(), adapter);

    const result = await registry.answer("session-1", answer(opened.promptId, 1, "stale"));

    expect(result).toEqual({
      ok: false,
      code: "prompt_revision_mismatch",
      currentRevision: 2,
    });
    expect(writes).toBe(0);
  });

  it("serializes different-key races so exactly one provider response occurs", async () => {
    let release: () => void = () => {};
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let writes = 0;
    const adapter: PromptAnswerAdapter = async () => {
      writes += 1;
      await blocked;
      return { ok: true };
    };
    const registry = new PromptRegistry({ createId: ids() });
    const opened = registry.open(draft(), adapter);

    const first = registry.answer("session-1", answer(opened.promptId, 1, "client-a"));
    const second = registry.answer("session-1", answer(opened.promptId, 1, "client-b"));
    await Promise.resolve();
    release();
    const results = await Promise.all([first, second]);

    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.find((result) => !result.ok)).toEqual({
      ok: false,
      code: "already_resolved",
    });
    expect(writes).toBe(1);
    expect(registry.get(opened.promptId)?.state).toBe("resolved");
  });

  it("replays an in-flight same-key retry and writes once", async () => {
    let writes = 0;
    const registry = new PromptRegistry({ createId: ids() });
    const opened = registry.open(draft(), async () => {
      writes += 1;
      return { ok: true };
    });

    const [first, retry] = await Promise.all([
      registry.answer("session-1", answer(opened.promptId, 1, "same-key")),
      registry.answer("session-1", answer(opened.promptId, 1, "same-key")),
    ]);

    expect(first).toEqual(retry);
    expect(first.ok).toBe(true);
    expect(writes).toBe(1);
  });

  it("preserves an external terminal transition while an answer is in flight", async () => {
    let release: () => void = () => {};
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const registry = new PromptRegistry({ createId: ids() });
    const opened = registry.open(draft(), async () => {
      await blocked;
      return { ok: true };
    });

    const pending = registry.answer("session-1", answer(opened.promptId, 1, "interrupted"));
    await Promise.resolve();
    registry.transition(opened.promptId, "cancelled", "provider_closed");
    release();

    await expect(pending).resolves.toEqual({ ok: false, code: "prompt_cancelled" });
    expect(registry.get(opened.promptId)?.state).toBe("cancelled");
  });

  it("rejects incomplete and unknown option answers before the adapter", async () => {
    let writes = 0;
    const registry = new PromptRegistry({ createId: ids() });
    const opened = registry.open(draft(), async () => {
      writes += 1;
      return { ok: true };
    });

    const incomplete = await registry.answer("session-1", {
      ...answer(opened.promptId, 1, "missing"),
      responses: [],
    });
    const unknown = await registry.answer(
      "session-1",
      answer(opened.promptId, 1, "unknown", "not-an-option"),
    );

    expect(incomplete).toEqual({ ok: false, code: "incomplete_answer" });
    expect(unknown).toEqual({ ok: false, code: "unknown_option" });
    expect(writes).toBe(0);
  });
  describe("a note beside an option", () => {
    const noted = (promptId: string, optionId: string): PromptAnswer => ({
      promptId,
      revision: 1,
      responses: [{ questionId: "question-1", optionIds: [optionId], text: "shorter" }],
      idempotencyKey: `note-${optionId}`,
    });

    it("passes the note to the adapter only for an option that accepts one", async () => {
      const seen: unknown[] = [];
      const registry = new PromptRegistry({ createId: ids() });
      const base = draft();
      const opened = registry.open(
        {
          ...base,
          questions: [
            { ...base.questions[0], options: [{ label: "A", acceptsNote: true }, { label: "B" }] },
          ],
        },
        async ({ answer: given }) => {
          seen.push(given.responses[0]);
          return { ok: true };
        },
      );

      expect(await registry.answer("session-1", noted(opened.promptId, "option-b"))).toEqual({
        ok: false,
        code: "note_not_accepted",
      });
      expect(seen).toEqual([]);
      expect((await registry.answer("session-1", noted(opened.promptId, "option-a"))).ok).toBe(
        true,
      );
      expect(seen).toEqual([
        { questionId: "question-1", optionIds: ["option-a"], text: "shorter" },
      ]);
    });

    it("refuses a note on a terminal question, even one that allows other", async () => {
      for (const allowOther of [false, true]) {
        let writes = 0;
        const registry = new PromptRegistry({ createId: ids() });
        const base = draft();
        const opened = registry.open(
          { ...base, questions: [{ ...base.questions[0], allowOther }] },
          async () => {
            writes += 1;
            return { ok: true };
          },
        );
        expect(await registry.answer("session-1", noted(opened.promptId, "option-a"))).toEqual({
          ok: false,
          code: "note_not_accepted",
        });
        expect(writes).toBe(0);
      }
    });
  });

  describe("the terminal's own free-text and chat rows", () => {
    const withOther = (allowOther: boolean): PromptDraft => {
      const base = draft();
      return { ...base, questions: [{ ...base.questions[0], allowOther }] };
    };
    const text = (promptId: string): PromptAnswer => ({
      promptId,
      revision: 1,
      responses: [{ questionId: "question-1", text: "something else" }],
      idempotencyKey: "text",
    });
    const chat = (promptId: string): PromptAnswer => ({
      promptId,
      revision: 1,
      responses: [{ questionId: "question-1", chatAbout: true }],
      idempotencyKey: "chat",
    });

    it("passes text and chat answers to the adapter when the question allows other", async () => {
      const seen: unknown[] = [];
      const registry = new PromptRegistry({ createId: ids() });
      const opened = registry.open(withOther(true), async ({ answer: given }) => {
        seen.push(given.responses[0]);
        return { ok: true };
      });

      await registry.answer("session-1", text(opened.promptId));
      const second = new PromptRegistry({ createId: ids() });
      const other = second.open(withOther(true), async ({ answer: given }) => {
        seen.push(given.responses[0]);
        return { ok: true };
      });
      await second.answer("session-1", chat(other.promptId));

      expect(seen).toEqual([
        { questionId: "question-1", text: "something else" },
        { questionId: "question-1", chatAbout: true },
      ]);
    });

    it("refuses both before the adapter when the question does not allow other", async () => {
      let writes = 0;
      const registry = new PromptRegistry({ createId: ids() });
      const opened = registry.open(withOther(false), async () => {
        writes += 1;
        return { ok: true };
      });

      expect(await registry.answer("session-1", text(opened.promptId))).toEqual({
        ok: false,
        code: "incomplete_answer",
      });
      expect(await registry.answer("session-1", chat(opened.promptId))).toEqual({
        ok: false,
        code: "incomplete_answer",
      });
      expect(writes).toBe(0);
    });
  });
});
