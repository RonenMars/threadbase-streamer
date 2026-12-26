import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import type { WebSocket } from "ws";
import { SessionHandlers, type SessionHandlersDeps } from "../src/api/handlers/sessions.handlers";
import { createLiveSessionOptions, type LiveSessionWiringDeps } from "../src/server-wiring";
import { PromptRegistry } from "../src/services/prompts/promptRegistry";
import {
  permissionPromptDraft,
  questionPromptDraft,
} from "../src/services/prompts/ptyPromptAdapter";
import {
  detectGateScreen,
  permissionGateKey,
} from "../src/services/questions/detectPermissionGate";
import type { AskQuestion, WSMessage } from "../src/types";

const SESSION = "session-1";
const GATE_SCREEN = [
  "╭──────────────────────────────────────────────────────╮",
  "│ Bash command                                         │",
  "│ npm test                                             │",
  "│ Do you want to proceed?                              │",
  "│ ❯ 2. Yes                                             │",
  "│   3. No                                              │",
  "│ Esc to cancel · Tab to amend                         │",
  "╰──────────────────────────────────────────────────────╯",
];
const QUESTIONS: AskQuestion[] = [
  {
    question: "Which language?",
    header: "Language",
    multiSelect: false,
    options: [
      { label: "TypeScript", description: "Typed JavaScript" },
      { label: "Rust", description: "Systems language" },
    ],
  },
];

describe("PTY prompt normalization", () => {
  it("maps a permission gate without leaking provider answer keys", () => {
    const gate = detectGateScreen(GATE_SCREEN);
    const draft = permissionPromptDraft(SESSION, gate);

    expect(draft).toMatchObject({
      sessionId: SESSION,
      intent: "approval",
      answerRequirement: "unknown",
      expiresAt: null,
      provenance: { source: "screen", confidence: "inferred" },
      questions: [
        {
          inputMode: "single",
          allowOther: false,
          secret: "unknown",
          options: [{ label: "Yes" }, { label: "No" }],
        },
      ],
    });
    expect(JSON.stringify(draft)).not.toContain("answerKeys");
    expect(JSON.stringify(draft)).not.toContain('"index"');
  });

  // A Codex picker prints a description under each option (#1042). It is
  // display text, so unlike the answer keys it does cross into the contract.
  it("carries a permission option's description into the prompt", () => {
    const draft = permissionPromptDraft(SESSION, {
      prompt: "Pick one",
      options: [
        { index: 1, label: "One", answerKeys: "1", description: "The first" },
        { index: 2, label: "Two", answerKeys: "2" },
      ],
    });

    expect(draft.questions[0].options).toEqual([
      { label: "One", description: "The first" },
      { label: "Two" },
    ]);
  });

  // A screen-scraped prompt cannot tell whether it carries a secret, so every
  // question it produces must say "unknown". A true would make the host treat a
  // visible picker as sensitive input (#716). Checked per question, across both
  // builders and a multi-question list.
  it("pins secret as unknown for every PTY-sourced question", () => {
    const gate = detectGateScreen(GATE_SCREEN);
    const twoQuestions: AskQuestion[] = [
      ...QUESTIONS,
      { ...QUESTIONS[0], question: "Second?", header: "" },
    ];

    const secrets = [
      ...permissionPromptDraft(SESSION, gate).questions,
      ...questionPromptDraft(SESSION, twoQuestions, "screen").questions,
      ...questionPromptDraft(SESSION, twoQuestions, "transcript").questions,
    ].map((question) => question.secret);

    expect(secrets).toEqual(["unknown", "unknown", "unknown", "unknown", "unknown"]);
  });

  // oversight: expiresAt is "a nullable absolute timestamp from authoritative
  // provider behavior", and a scraped prompt has no such authority — Claude
  // Code never tells us the gate has a lifetime.
  //
  // An invented deadline would expire a prompt whose picker is still painted on
  // screen, and expiry clears the pending maps (clearExpiredPendingPrompt), so
  // input arbitration would then let composer text through into a live picker,
  // where the first \r commits whatever option is highlighted. That is the exact
  // incident arbitration exists to prevent. Pinning it here keeps the question
  // theoretical instead of a race someone has to re-litigate later.
  it("gives a PTY-produced prompt no deadline, whatever the source", () => {
    const gate = detectGateScreen(GATE_SCREEN);

    expect(permissionPromptDraft(SESSION, gate).expiresAt).toBeNull();
    expect(questionPromptDraft(SESSION, QUESTIONS, "screen").expiresAt).toBeNull();
    expect(questionPromptDraft(SESSION, QUESTIONS, "transcript").expiresAt).toBeNull();
  });

  it("offers the terminal's own rows only on a lone single-select transcript question", () => {
    const multi: AskQuestion[] = [{ ...QUESTIONS[0], multiSelect: true }];
    const flags = (draft: ReturnType<typeof questionPromptDraft>) =>
      draft.questions.map((question) => question.allowOther);

    expect(flags(questionPromptDraft(SESSION, QUESTIONS, "transcript"))).toEqual([true]);
    expect(flags(questionPromptDraft(SESSION, QUESTIONS, "screen"))).toEqual([false]);
    expect(flags(questionPromptDraft(SESSION, multi, "transcript"))).toEqual([false]);
    expect(flags(questionPromptDraft(SESSION, [QUESTIONS[0], QUESTIONS[0]], "transcript"))).toEqual(
      [false, false],
    );
  });

  it("maps JSONL questions as authoritative transcript provenance", () => {
    const draft = questionPromptDraft(SESSION, QUESTIONS, "transcript");

    expect(draft).toMatchObject({
      intent: "question",
      message: "Which language?",
      title: "Language",
      provenance: { source: "transcript", confidence: "authoritative" },
      questions: [
        {
          text: "Which language?",
          inputMode: "single",
          secret: "unknown",
          options: [
            { label: "TypeScript", description: "Typed JavaScript" },
            { label: "Rust", description: "Systems language" },
          ],
        },
      ],
    });
  });
});

type Frame = WSMessage | { type: "prompt_event"; sequence: number; prompt: any };

function harness(
  options: { hasSession?: boolean; outputLines?: string[] | Promise<string[]> } = {},
) {
  const frames: Frame[] = [];
  const written: string[] = [];
  const pendingPermission: SessionHandlersDeps["pendingPermission"] = new Map();
  const pendingQuestions: SessionHandlersDeps["pendingQuestions"] = new Map();
  let next = 0;
  const registry = new PromptRegistry({
    createId: () => `opaque-${++next}`,
    emit: (event) => frames.push(event),
  });
  const deps = {
    promptRegistry: registry,
    pendingPermission,
    pendingPermissionKey: new Map(),
    pendingQuestions,
    pendingQuestionKey: new Map(),
    sessionSubscribers: new Map<string, Set<WebSocket>>(),
    wsHub: {
      broadcastToClients: (_clients: Iterable<WebSocket>, frame: WSMessage) => frames.push(frame),
    },
    sessionStore: { getManaged: () => null },
    ptyManager: {
      isInputLocked: () => false,
      hasSession: () => options.hasSession ?? false,
      getOutputLines: () => options.outputLines ?? [],
      sendKeys: (_sessionId: string, keys: string) => written.push(keys),
    },
    log: () => ({ info: () => {}, warn: () => {}, debug: () => {} }),
  };
  return {
    handlers: new SessionHandlers(deps as unknown as SessionHandlersDeps),
    frames,
    registry,
    pendingPermission,
    pendingQuestions,
    written,
  };
}

const promptStates = (h: ReturnType<typeof harness>, state: string) =>
  h.frames.filter(
    (frame) => frame.type === "prompt_event" && (frame as any).prompt.state === state,
  );

// The legacy /permission/answer route with nothing on screen: gateClosed()
// cancels the normalized prompt and clears the pending maps, while the host —
// which never saw this — keeps its occurrence id.
async function legacyAnswerFindsGateClosed(h: ReturnType<typeof harness>): Promise<void> {
  const pending = h.pendingPermission.get(SESSION);
  const req = Readable.from([
    Buffer.from(
      JSON.stringify({
        contentKey: permissionGateKey(pending ?? { options: [] }),
        optionIndex: 0,
        gateId: pending?.gateId,
      }),
    ),
  ]) as unknown as IncomingMessage;
  const res = { writeHead: () => {}, end: () => {} } as unknown as ServerResponse;
  await h.handlers.handlePermissionAnswer(SESSION, req, res);
}

describe("legacy and provider-neutral producer events", () => {
  it("opens one registry prompt beside the legacy permission event", () => {
    const h = harness();
    h.handlers.handlePermissionChange(SESSION, detectGateScreen(GATE_SCREEN));

    const legacy = h.frames.find((frame) => frame.type === "permission");
    const normalized = h.frames.find((frame) => frame.type === "prompt_event") as any;
    expect(legacy).toMatchObject({ type: "permission", sessionId: SESSION });
    expect(normalized).toMatchObject({
      type: "prompt_event",
      sequence: 1,
      prompt: { state: "open", intent: "approval", revision: 1 },
    });
    expect((legacy as Extract<WSMessage, { type: "permission" }>).gateId).toBe(
      normalized.prompt.promptId,
    );
  });

  // The same rule one layer up: a deadline added in a handler rather than in the
  // draft factory would slip past the test above, so assert it on what the
  // registry actually holds after every PTY producer has run.
  it("opens no PTY prompt with a deadline, through any producer", () => {
    const h = harness();
    h.handlers.handlePermissionChange(SESSION, detectGateScreen(GATE_SCREEN));
    h.handlers.handleLiveQuestion(SESSION, QUESTIONS);
    h.handlers.handleJsonlQuestion(SESSION, "toolu_pinned", QUESTIONS, "jsonl");

    const prompts = h.registry.snapshot(SESSION).prompts;
    expect(prompts.map((prompt) => prompt.expiresAt)).toEqual([null, null]);
    // Positive control: all three producers really ran, so the assertion above
    // is not passing over an empty or half-populated registry.
    expect(prompts.map((prompt) => prompt.provenance.source).sort()).toEqual([
      "screen",
      "transcript",
    ]);
  });

  it("keeps an optionless OSC fallback legacy-only until the gate is actionable", () => {
    const h = harness();
    h.handlers.handlePermissionChange(SESSION, { options: [] });

    expect(h.frames.some((frame) => frame.type === "permission")).toBe(true);
    expect(h.frames.some((frame) => frame.type === "prompt_event")).toBe(false);

    h.handlers.handlePermissionChange(SESSION, detectGateScreen(GATE_SCREEN));

    expect(h.frames.find((frame) => frame.type === "prompt_event")).toMatchObject({
      prompt: {
        state: "open",
        questions: [{ options: [{ label: "Yes" }, { label: "No" }] }],
      },
    });
  });

  it("maps an opaque permission option back to the provider answer bytes", async () => {
    const h = harness();
    h.handlers.handlePermissionChange(SESSION, detectGateScreen(GATE_SCREEN));
    const prompt = h.registry.snapshot(SESSION).prompts[0];

    const outcome = await h.registry.answer(SESSION, {
      promptId: prompt.promptId,
      revision: prompt.revision,
      responses: [
        {
          questionId: prompt.questions[0].questionId,
          optionIds: [prompt.questions[0].options[1].optionId],
        },
      ],
      idempotencyKey: "permission-answer-1",
    });

    expect(outcome.ok).toBe(true);
    expect(h.written).toEqual(["3\r"]);
  });

  it("does not write an old permission answer after a new gate replaces it", async () => {
    let releaseScreen: (lines: string[]) => void = () => {};
    let screenReadStarted: () => void = () => {};
    const screenRead = new Promise<string[]>((resolve) => {
      releaseScreen = resolve;
    });
    const started = new Promise<void>((resolve) => {
      screenReadStarted = resolve;
    });
    const h = harness({ hasSession: true, outputLines: screenRead });
    const getOutputLines = (h.handlers as unknown as { deps: SessionHandlersDeps }).deps.ptyManager
      .getOutputLines as () => Promise<string[]>;
    (h.handlers as unknown as { deps: SessionHandlersDeps }).deps.ptyManager.getOutputLines =
      () => {
        screenReadStarted();
        return getOutputLines();
      };
    h.handlers.handlePermissionChange(SESSION, detectGateScreen(GATE_SCREEN));
    const prompt = h.registry.snapshot(SESSION).prompts[0];
    const pending = h.registry.answer(SESSION, {
      promptId: prompt.promptId,
      revision: prompt.revision,
      responses: [
        {
          questionId: prompt.questions[0].questionId,
          optionIds: [prompt.questions[0].options[1].optionId],
        },
      ],
      idempotencyKey: "replaced-permission-answer",
    });
    await started;

    h.handlers.handlePermissionChange(
      SESSION,
      detectGateScreen(GATE_SCREEN.map((line) => line.replace("npm test", "npm publish"))),
    );
    releaseScreen(GATE_SCREEN);

    await expect(pending).resolves.toEqual({ ok: false, code: "prompt_cancelled" });
    expect(h.written).toEqual([]);
  });

  it("marks the normalized permission resolved when a legacy client answers", async () => {
    const h = harness();
    h.handlers.handlePermissionChange(SESSION, detectGateScreen(GATE_SCREEN));
    const gate = h.pendingPermission.get(SESSION);
    const req = Readable.from([
      Buffer.from(
        JSON.stringify({
          contentKey: permissionGateKey(gate ?? { options: [] }),
          optionIndex: 0,
          gateId: gate?.gateId,
        }),
      ),
    ]) as unknown as IncomingMessage;
    const res = { writeHead: () => {}, end: () => {} } as unknown as ServerResponse;

    await h.handlers.handlePermissionAnswer(SESSION, req, res);

    expect(h.registry.get(gate?.promptId ?? "")?.state).toBe("resolved");
    expect(() => h.handlers.handlePermissionChange(SESSION, null)).not.toThrow();
  });

  it("opens a new permission after the resolved gate is replaced before its close signal", async () => {
    const h = harness();
    h.handlers.handlePermissionChange(SESSION, detectGateScreen(GATE_SCREEN));
    const first = h.registry.snapshot(SESSION).prompts[0];
    await h.registry.answer(SESSION, {
      promptId: first.promptId,
      revision: first.revision,
      responses: [
        {
          questionId: first.questions[0].questionId,
          optionIds: [first.questions[0].options[0].optionId],
        },
      ],
      idempotencyKey: "resolved-before-replacement",
    });

    h.handlers.handlePermissionChange(
      SESSION,
      detectGateScreen(GATE_SCREEN.map((line) => line.replace("npm test", "npm publish"))),
    );

    const actionable = h.registry
      .snapshot(SESSION)
      .prompts.filter((prompt) => prompt.state === "open" || prompt.state === "updated");
    expect(actionable).toHaveLength(1);
    expect(actionable[0].promptId).not.toBe(first.promptId);
  });

  it("does not collapse identical host gates with different occurrence ids", async () => {
    const h = harness();
    const gate = detectGateScreen(GATE_SCREEN);
    h.handlers.handlePermissionChange(SESSION, gate, "host-occurrence-a");
    const first = h.registry.get("host-occurrence-a");
    await h.registry.answer(SESSION, {
      promptId: first?.promptId ?? "",
      revision: first?.revision ?? 0,
      responses: [
        {
          questionId: first?.questions[0].questionId ?? "",
          optionIds: [first?.questions[0].options[0].optionId ?? ""],
        },
      ],
      idempotencyKey: "identical-host-gate-a",
    });

    h.handlers.handlePermissionChange(SESSION, gate, "host-occurrence-b");

    expect(h.registry.get("host-occurrence-b")?.state).toBe("open");
  });

  it("cancels the normalized permission when a legacy answer finds the gate closed", async () => {
    const h = harness({ hasSession: true, outputLines: [] });
    h.handlers.handlePermissionChange(SESSION, detectGateScreen(GATE_SCREEN));
    const gate = h.pendingPermission.get(SESSION);
    const req = Readable.from([
      Buffer.from(
        JSON.stringify({
          contentKey: permissionGateKey(gate ?? { options: [] }),
          optionIndex: 0,
          gateId: gate?.gateId,
        }),
      ),
    ]) as unknown as IncomingMessage;
    const res = { writeHead: () => {}, end: () => {} } as unknown as ServerResponse;

    await h.handlers.handlePermissionAnswer(SESSION, req, res);

    expect(h.registry.get(gate?.promptId ?? "")?.state).toBe("cancelled");
  });

  // The host keeps one occurrence id while its detector sees the same gate, so
  // a streamer-side clear it never saw (this one, or a question timeout) leaves
  // that id on a terminal record. The next repaint replays it into open(),
  // inside a detector callback with no catch above it.
  it("reopens a host gate whose occurrence id a legacy gate_closed already retired", async () => {
    const h = harness({ hasSession: true, outputLines: [] });
    const gate = detectGateScreen(GATE_SCREEN);
    h.handlers.handlePermissionChange(SESSION, gate, "host-occurrence-c");
    const pending = h.pendingPermission.get(SESSION);
    const req = Readable.from([
      Buffer.from(
        JSON.stringify({
          contentKey: permissionGateKey(pending ?? { options: [] }),
          optionIndex: 0,
          gateId: pending?.gateId,
        }),
      ),
    ]) as unknown as IncomingMessage;
    const res = { writeHead: () => {}, end: () => {} } as unknown as ServerResponse;
    await h.handlers.handlePermissionAnswer(SESSION, req, res);
    expect(h.registry.get("host-occurrence-c")?.state).toBe("cancelled");

    expect(() =>
      h.handlers.handlePermissionChange(SESSION, gate, "host-occurrence-c"),
    ).not.toThrow();

    const reopened = h.pendingPermission.get(SESSION);
    expect(reopened?.gateId).not.toBe(pending?.gateId);
    expect(h.registry.get(reopened?.promptId ?? "")?.state).toBe("open");
    expect(h.frames.filter((frame) => frame.type === "permission")).toHaveLength(2);
    expect(
      h.frames.filter(
        (frame) => frame.type === "prompt_event" && (frame as any).prompt.state === "open",
      ),
    ).toHaveLength(2);
  });

  // After that reopen the pending entry carries a FRESH promptId while the host
  // keeps sending the original occurrence — host.ts reuses its id for as long
  // as permissionGateKey(gate) is unchanged, and that key excludes the cursor.
  // Comparing promptId to the occurrence therefore fails on every subsequent
  // repaint and churns a cancel+open pair per paint.
  it("keeps the reopened prompt across cursor repaints of the same occurrence", async () => {
    const h = harness({ hasSession: true, outputLines: [] });
    const gate = detectGateScreen(GATE_SCREEN);
    h.handlers.handlePermissionChange(SESSION, gate, "host-occurrence-e");
    await legacyAnswerFindsGateClosed(h);
    h.handlers.handlePermissionChange(SESSION, gate, "host-occurrence-e");
    const reopened = h.pendingPermission.get(SESSION);

    h.handlers.handlePermissionChange(SESSION, { ...gate, cursor: 3 }, "host-occurrence-e");
    h.handlers.handlePermissionChange(SESSION, { ...gate, cursor: 4 }, "host-occurrence-e");

    expect(promptStates(h, "open")).toHaveLength(2);
    expect(promptStates(h, "cancelled")).toHaveLength(1);
    expect(h.pendingPermission.get(SESSION)?.promptId).toBe(reopened?.promptId);
    expect(h.pendingPermission.get(SESSION)?.gateId).toBe(reopened?.gateId);
  });

  it("still replaces the reopened prompt when the host mints a different occurrence", async () => {
    const h = harness({ hasSession: true, outputLines: [] });
    const gate = detectGateScreen(GATE_SCREEN);
    h.handlers.handlePermissionChange(SESSION, gate, "host-occurrence-e");
    await legacyAnswerFindsGateClosed(h);
    h.handlers.handlePermissionChange(SESSION, gate, "host-occurrence-e");
    const reopened = h.pendingPermission.get(SESSION);

    h.handlers.handlePermissionChange(SESSION, { ...gate, cursor: 3 }, "host-occurrence-e");
    h.handlers.handlePermissionChange(SESSION, { ...gate, cursor: 4 }, "host-occurrence-f");

    expect(promptStates(h, "open")).toHaveLength(3);
    expect(promptStates(h, "cancelled")).toHaveLength(2);
    expect(h.pendingPermission.get(SESSION)?.promptId).not.toBe(reopened?.promptId);
  });

  it("does not revise the normalized prompt for a cursor-only repaint", () => {
    const h = harness();
    const gate = detectGateScreen(GATE_SCREEN);
    h.handlers.handlePermissionChange(SESSION, gate);
    h.handlers.handlePermissionChange(SESSION, { ...gate, cursor: 3 });

    expect(h.frames.filter((frame) => frame.type === "prompt_event")).toHaveLength(1);
    expect(h.frames.filter((frame) => frame.type === "permission")).toHaveLength(2);
  });

  it("publishes terminal cancellation beside the legacy close event", () => {
    const h = harness();
    h.handlers.handlePermissionChange(SESSION, detectGateScreen(GATE_SCREEN));
    h.handlers.handlePermissionChange(SESSION, null);

    const promptEvents = h.frames.filter((frame) => frame.type === "prompt_event") as any[];
    expect(promptEvents.map((frame) => frame.prompt.state)).toEqual(["open", "cancelled"]);
    expect(h.frames.some((frame) => frame.type === "permission_cancelled")).toBe(true);
  });

  it("opens a normalized question beside the legacy question event", () => {
    const h = harness();
    h.handlers.handleLiveQuestion(SESSION, QUESTIONS);

    expect(h.frames.some((frame) => frame.type === "question")).toBe(true);
    expect(h.frames.find((frame) => frame.type === "prompt_event")).toMatchObject({
      prompt: { intent: "question", state: "open" },
    });
    expect(h.pendingQuestions.get(SESSION)?.promptId).toBeTruthy();
  });

  it("does not collapse identical host questions with different occurrence ids", async () => {
    const h = harness();
    h.handlers.handleLiveQuestion(SESSION, QUESTIONS, "host-question-a");
    const first = h.registry.get("host-question-a");
    await h.registry.answer(SESSION, {
      promptId: first?.promptId ?? "",
      revision: first?.revision ?? 0,
      responses: [
        {
          questionId: first?.questions[0].questionId ?? "",
          optionIds: [first?.questions[0].options[0].optionId ?? ""],
        },
      ],
      idempotencyKey: "identical-host-question-a",
    });

    h.handlers.handleLiveQuestion(SESSION, QUESTIONS, "host-question-b");

    expect(h.registry.get("host-question-b")?.state).toBe("open");
  });

  it("maps an opaque question option back to the rendered picker bytes", async () => {
    const h = harness();
    h.handlers.handleLiveQuestion(SESSION, QUESTIONS);
    const prompt = h.registry.snapshot(SESSION).prompts[0];

    const outcome = await h.registry.answer(SESSION, {
      promptId: prompt.promptId,
      revision: prompt.revision,
      responses: [
        {
          questionId: prompt.questions[0].questionId,
          optionIds: [prompt.questions[0].options[1].optionId],
        },
      ],
      idempotencyKey: "question-answer-1",
    });

    expect(outcome.ok).toBe(true);
    expect(h.written).toEqual(["\u001b[B\r"]);
  });

  it("does not write an old question answer after a new menu replaces it", async () => {
    let releaseScreen: (lines: string[]) => void = () => {};
    let screenReadStarted: () => void = () => {};
    const screenRead = new Promise<string[]>((resolve) => {
      releaseScreen = resolve;
    });
    const started = new Promise<void>((resolve) => {
      screenReadStarted = resolve;
    });
    const h = harness({ hasSession: true, outputLines: screenRead });
    const getOutputLines = (h.handlers as unknown as { deps: SessionHandlersDeps }).deps.ptyManager
      .getOutputLines as () => Promise<string[]>;
    (h.handlers as unknown as { deps: SessionHandlersDeps }).deps.ptyManager.getOutputLines =
      () => {
        screenReadStarted();
        return getOutputLines();
      };
    h.handlers.handleLiveQuestion(SESSION, QUESTIONS);
    const prompt = h.registry.snapshot(SESSION).prompts[0];
    const pending = h.registry.answer(SESSION, {
      promptId: prompt.promptId,
      revision: prompt.revision,
      responses: [
        {
          questionId: prompt.questions[0].questionId,
          optionIds: [prompt.questions[0].options[1].optionId],
        },
      ],
      idempotencyKey: "replaced-question-answer",
    });
    await started;

    h.handlers.handleLiveQuestion(SESSION, [
      {
        question: "Which database?",
        header: "Database",
        multiSelect: false,
        options: [{ label: "SQLite" }, { label: "Postgres" }],
      },
    ]);
    releaseScreen(["Enter to select"]);

    await expect(pending).resolves.toEqual({ ok: false, code: "prompt_cancelled" });
    expect(h.written).toEqual([]);
  });

  it("marks the normalized question resolved when a legacy client answers", async () => {
    const h = harness();
    h.handlers.handleLiveQuestion(SESSION, QUESTIONS);
    const pending = h.pendingQuestions.get(SESSION);
    const req = Readable.from([
      Buffer.from(
        JSON.stringify({
          toolUseId: pending?.toolUseId,
          answers: { "Which language?": "Rust" },
        }),
      ),
    ]) as unknown as IncomingMessage;
    const res = { writeHead: () => {}, end: () => {} } as unknown as ServerResponse;

    await h.handlers.handleSendAnswer(SESSION, req, res);

    expect(h.registry.get(pending?.promptId ?? "")?.state).toBe("resolved");
  });

  it("cancels the normalized question when a legacy answer finds the menu gone", async () => {
    const h = harness({ hasSession: true, outputLines: [] });
    h.handlers.handleLiveQuestion(SESSION, QUESTIONS);
    const pending = h.pendingQuestions.get(SESSION);
    const req = Readable.from([
      Buffer.from(
        JSON.stringify({
          toolUseId: pending?.toolUseId,
          answers: { "Which language?": "Rust" },
        }),
      ),
    ]) as unknown as IncomingMessage;
    const res = { writeHead: () => {}, end: () => {} } as unknown as ServerResponse;

    await h.handlers.handleSendAnswer(SESSION, req, res);

    expect(h.registry.get(pending?.promptId ?? "")?.state).toBe("cancelled");
  });

  it("reopens a host question whose occurrence id a cancelled menu already retired", async () => {
    const h = harness({ hasSession: true, outputLines: [] });
    h.handlers.handleLiveQuestion(SESSION, QUESTIONS, "host-question-c");
    const pending = h.pendingQuestions.get(SESSION);
    const req = Readable.from([
      Buffer.from(
        JSON.stringify({
          toolUseId: pending?.toolUseId,
          answers: { "Which language?": "Rust" },
        }),
      ),
    ]) as unknown as IncomingMessage;
    const res = { writeHead: () => {}, end: () => {} } as unknown as ServerResponse;
    await h.handlers.handleSendAnswer(SESSION, req, res);
    expect(h.registry.get("host-question-c")?.state).toBe("cancelled");

    expect(() =>
      h.handlers.handleLiveQuestion(SESSION, QUESTIONS, "host-question-c"),
    ).not.toThrow();

    const reopened = h.pendingQuestions.get(SESSION);
    expect(reopened?.promptId).not.toBe("host-question-c");
    expect(h.registry.get(reopened?.promptId ?? "")?.state).toBe("open");
  });
});

// #724: the contract answer paths (the question adapter behind /prompt/answer,
// and raw-key Enter) deleted pendingQuestionKey on success, unlike the legacy
// /answer route. The next scrape of a menu still painted after its answer then
// minted a fresh `open` revision-1 prompt and a second `question` broadcast for
// a question already answered — reproduced as a snapshot of
// [[resolved, 2], [open, 1]] and two `question` frames.
describe("#724: an answered question whose menu is still painted", () => {
  const MENU_SCREEN = [
    "  Which language?",
    "❯ 1. TypeScript",
    "  2. Rust",
    "  Enter to select · ↑/↓ to navigate · Esc to cancel",
  ];
  const actionable = (h: ReturnType<typeof harness>) =>
    h.registry
      .snapshot(SESSION)
      .prompts.filter((prompt) => prompt.state === "open" || prompt.state === "updated");
  const questionFrames = (h: ReturnType<typeof harness>) =>
    h.frames.filter((frame) => frame.type === "question");

  async function answerByContract(h: ReturnType<typeof harness>): Promise<void> {
    const prompt = h.registry.snapshot(SESSION).prompts[0];
    const outcome = await h.registry.answer(SESSION, {
      promptId: prompt.promptId,
      revision: prompt.revision,
      responses: [
        {
          questionId: prompt.questions[0].questionId,
          optionIds: [prompt.questions[0].options[1].optionId],
        },
      ],
      idempotencyKey: "answer-724",
    });
    expect(outcome.ok).toBe(true);
  }

  it("does not re-mint the repaint after a contract answer", async () => {
    const h = harness();
    h.handlers.handleLiveQuestion(SESSION, QUESTIONS);
    await answerByContract(h);

    h.handlers.handleLiveQuestion(SESSION, QUESTIONS);

    expect(actionable(h)).toEqual([]);
    expect(questionFrames(h)).toHaveLength(1);
  });

  it("does not re-mint the repaint after a raw-key Enter", async () => {
    const h = harness({ hasSession: true, outputLines: MENU_SCREEN });
    h.handlers.handleLiveQuestion(SESSION, QUESTIONS);
    const promptId = h.pendingQuestions.get(SESSION)?.promptId;
    let status = 0;
    const res = {
      writeHead: (code: number) => {
        status = code;
      },
      end: () => {},
    } as unknown as ServerResponse;
    await h.handlers.handleRawKey(
      SESSION,
      Readable.from([
        Buffer.from(JSON.stringify({ action: "enter", promptId, confirm: true })),
      ]) as unknown as IncomingMessage,
      res,
    );
    expect(status).toBe(200);
    expect(h.written).toEqual(["\r"]);

    h.handlers.handleLiveQuestion(SESSION, QUESTIONS);

    expect(actionable(h)).toEqual([]);
    expect(questionFrames(h)).toHaveLength(1);
  });

  it("still opens a different question after the answer", async () => {
    const h = harness();
    h.handlers.handleLiveQuestion(SESSION, QUESTIONS);
    await answerByContract(h);

    h.handlers.handleLiveQuestion(SESSION, [
      {
        question: "Which database?",
        header: "Database",
        multiSelect: false,
        options: [
          { label: "SQLite", description: "" },
          { label: "Postgres", description: "" },
        ],
      },
    ]);

    expect(actionable(h)).toHaveLength(1);
    expect(questionFrames(h)).toHaveLength(2);
  });

  it("still opens the same question re-asked after its menu left the screen", async () => {
    const h = harness();
    h.handlers.handleLiveQuestion(SESSION, QUESTIONS);
    await answerByContract(h);
    // The production clear, through the real wiring: pty-manager saw the menu go.
    const deps = (h.handlers as unknown as { deps: SessionHandlersDeps }).deps;
    createLiveSessionOptions({
      pendingQuestionKey: deps.pendingQuestionKey,
      cancelPendingQuestion: () => {},
      waitingInputNotifier: () => null,
    } as unknown as LiveSessionWiringDeps).onLiveQuestionGone?.(SESSION);

    h.handlers.handleLiveQuestion(SESSION, QUESTIONS);

    expect(actionable(h)).toHaveLength(1);
    expect(questionFrames(h)).toHaveLength(2);
  });
});

// The permission half of #724 is deliberately NOT re-fixed: pty-manager's
// closedGateKey trade-off lets a box still painted after its answer re-mint as
// a transient, and that transient self-cancels (provider_closed) the moment the
// box leaves the screen. The issue asks for that self-cancel to be pinned by a
// test rather than relied on.
describe("#724: the answered-gate teardown transient", () => {
  it("leaves no permission prompt open once the box leaves the screen", async () => {
    const h = harness();
    const deps = (h.handlers as unknown as { deps: SessionHandlersDeps }).deps;
    // PTYManager.sendKeys closes the gate from inside the write when the bytes answer it.
    deps.ptyManager.sendKeys = (_sessionId: string, keys: string) => {
      h.written.push(keys);
      h.handlers.handlePermissionChange(SESSION, null);
    };
    h.handlers.handlePermissionChange(SESSION, detectGateScreen(GATE_SCREEN));
    const answered = h.registry.snapshot(SESSION).prompts[0];
    const outcome = await h.registry.answer(SESSION, {
      promptId: answered.promptId,
      revision: answered.revision,
      responses: [
        {
          questionId: answered.questions[0].questionId,
          optionIds: [answered.questions[0].options[0].optionId],
        },
      ],
      idempotencyKey: "gate-724",
    });
    expect(outcome.ok).toBe(true);
    expect(h.written).toEqual(["2\r"]);
    expect(h.registry.get(answered.promptId)?.state).toBe("resolved");

    // Still painted: the next pass re-mints. That transient is asserted, not fixed.
    h.handlers.handlePermissionChange(SESSION, detectGateScreen(GATE_SCREEN));
    const transient = h.pendingPermission.get(SESSION)?.promptId ?? "";
    expect(transient).not.toBe(answered.promptId);
    expect(h.registry.get(transient)?.state).toBe("open");

    // The box leaves the screen: the detector's close retires the transient.
    h.handlers.handlePermissionChange(SESSION, null);

    expect(h.registry.get(transient)).toMatchObject({
      state: "cancelled",
      terminalReason: "provider_closed",
    });
    expect(
      h.registry
        .snapshot(SESSION)
        .prompts.filter((prompt) => prompt.state === "open" || prompt.state === "updated"),
    ).toEqual([]);
  });
});
