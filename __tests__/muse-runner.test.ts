import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppServerTransport } from "../src/codex-app-server-client";
import { MuseRunner } from "../src/muse-runner";

const FIXTURES = join(__dirname, "fixtures", "muse-serve", "1.5.5");
const SESSION = "00000000-0000-7000-8000-000000000001";
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/;

type Reply = { result?: unknown; error?: unknown };

/** Shared half: records what the runner writes and lets a test push frames at it. */
abstract class FakeTransport implements AppServerTransport {
  pid = 4242;
  sent: any[] = [];
  killed: string | null = null;
  private lineCb: (line: string) => void = () => {};
  private exitCb: (code: number | null) => void = () => {};
  protected abstract onRequest(msg: any): void;

  write(line: string): void {
    const msg = JSON.parse(line);
    this.sent.push(msg);
    if (msg.id !== undefined && msg.method) setImmediate(() => this.onRequest(msg));
  }
  onLine(cb: (line: string) => void): void {
    this.lineCb = cb;
  }
  onExit(cb: (code: number | null) => void): void {
    this.exitCb = cb;
  }
  kill(signal?: NodeJS.Signals): void {
    this.killed = signal ?? "SIGTERM";
    this.exitCb(null);
  }
  crash(code: number): void {
    this.exitCb(code);
  }
  emit(msg: unknown): void {
    this.lineCb(JSON.stringify(msg));
  }
  requests(method: string): any[] {
    return this.sent.filter((m) => m.method === method).map((m) => m.params);
  }
}

/**
 * Plays a capture back in its real order. The capture marks where the client sent
 * each request (`{"sent":{…}}`), and a request releases the server lines up to the
 * next mark, so an approval's `requested` repeat lands after the decision as it did live.
 */
class ReplayTransport extends FakeTransport {
  private frames: any[];
  constructor(fixture: string) {
    super();
    this.frames = readFileSync(join(FIXTURES, `${fixture}.jsonl`), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
  }
  protected onRequest(msg: any): void {
    const mark = this.frames.shift();
    if (mark?.sent?.method !== msg.method) {
      throw new Error(`capture expects ${mark?.sent?.method}, runner sent ${msg.method}`);
    }
    while (this.frames.length > 0 && !this.frames[0].sent) this.emit(this.frames.shift());
  }
}

/** Answers the handshake; everything after it comes from the test. */
class ScriptedTransport extends FakeTransport {
  constructor(private replies: Record<string, Reply> = {}) {
    super();
  }
  protected onRequest(msg: any): void {
    const ok: Record<string, Reply> = {
      initialize: { result: { serverInfo: { name: "muse", version: "1.5.5" } } },
      "session/start": { result: { session: { sessionId: SESSION } } },
      "session/resume": { result: { session: { sessionId: SESSION } } },
    };
    this.emit({
      jsonrpc: "2.0",
      id: msg.id,
      ...(this.replies[msg.method] ?? ok[msg.method] ?? { result: {} }),
    });
  }
  notify(method: string, params: Record<string, unknown>): void {
    this.emit({ jsonrpc: "2.0", method, params: { sessionId: SESSION, ...params } });
  }
  ask(method: string, params: Record<string, unknown>): void {
    this.emit({ jsonrpc: "2.0", id: 900, method, params: { sessionId: SESSION, ...params } });
  }
}

let dir: string;
let project: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "muse-runner-")));
  project = join(dir, "project");
  mkdirSync(project);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function build<T extends FakeTransport>(transport: T) {
  const statuses: any[] = [];
  const events: any[] = [];
  const gates: any[] = [];
  const runner = new MuseRunner({
    onStatusChange: (s: any) => statuses.push({ ...s }),
    onSessionEvent: (_id: string, e: any) => events.push(e),
    onPermissionChange: (_id: string, gate: any) => gates.push(gate),
    spawnTransport: () => transport,
  } as any);
  return { runner, transport, statuses, events, gates };
}
const step = (s: any) => `${s.status}/${s.statusSource}`;
const TURN = ["running/turn-signal", "waiting_input/turn-signal"];
const keyOf = (gate: any, label: string) =>
  gate.options.find((o: any) => o.label === label).answerKeys;

const approval = (over: Record<string, unknown> = {}) => ({
  approvalId: "ap-1",
  turnId: "turn-1",
  itemId: "item-1",
  toolCallId: "call_1",
  toolName: "bash",
  rawArgs: "{}",
  subject: { kind: "shell", command: "make deploy", workspaceRoot: "/work/project", stages: [] },
  currentRequirementId: { approvalId: "ap-1", sourceIndex: 0 },
  availableChoices: [
    { choiceId: "allow_once", label: "Allow once", decision: "approved", scope: "once" },
    { choiceId: "abort", label: "Reject", decision: "abort", scope: "once" },
  ],
  ...over,
});

describe("MuseRunner start", () => {
  it("opens a session it named itself, asking for approvals, on canonical folders", async () => {
    symlinkSync(project, join(dir, "link"));
    mkdirSync(join(dir, "extra"));
    const { runner, transport, statuses } = build(new ScriptedTransport());
    const session = await runner.startFresh({
      projectPath: join(dir, "link"),
      additionalPaths: [join(dir, "extra")],
      // The streamer's Claude defaults. Muse accepts an unknown model at start and
      // fails every turn afterwards, so they must not reach it.
      model: "sonnet",
      effort: "low",
    } as any);

    expect(transport.sent.map((m) => m.method)).toEqual([
      "initialize",
      "initialized",
      "session/start",
    ]);
    const [start] = transport.requests("session/start");
    expect(start.sessionId).toMatch(UUID_V7);
    expect(start.commandId).toMatch(UUID_V7);
    expect(start.permissionProfile).toBe(":ask-me");
    // Muse refuses a symlink outright.
    expect(start.workspaceRoots).toEqual([project, join(dir, "extra")]);
    expect(JSON.stringify(transport.sent)).not.toMatch(/sonnet|"low"/);

    expect(session).toMatchObject({
      id: SESSION,
      provider: "muse",
      status: "waiting_input",
      statusSource: "thread-ready",
      projectPath: join(dir, "link"),
    });
    expect(statuses.map(step)).toEqual(["waiting_input/thread-ready"]);
    expect(runner.getPid(SESSION)).toBe(4242);
    expect(JSON.stringify(session)).not.toContain("transport");
  });

  it("kills the server when the session cannot be opened", async () => {
    const { runner, transport } = build(
      new ScriptedTransport({ "session/start": { error: { code: -32602, message: "bad root" } } }),
    );
    await expect(runner.startFresh({ projectPath: project })).rejects.toThrow("bad root");
    expect(transport.killed).toBe("SIGTERM");
    expect(runner.listSessions()).toEqual([]);
  });

  it("resumes by id and restates the folders on the first turn only", async () => {
    // `session/resume` takes no folders, so without this an extra folder is lost.
    mkdirSync(join(dir, "extra"));
    const { runner, transport } = build(new ScriptedTransport());
    await runner.start(SESSION, { projectPath: project, additionalPaths: [join(dir, "extra")] });
    expect(transport.requests("session/resume")[0]).toMatchObject({
      sessionId: SESSION,
      permissionProfile: ":ask-me",
    });
    runner.sendInput(SESSION, "one");
    await vi.waitFor(() => expect(transport.requests("turn/start")).toHaveLength(1));
    await new Promise((r) => setImmediate(() => setImmediate(r)));
    runner.sendInput(SESSION, "two");
    const [first, second] = transport.requests("turn/start");
    expect(first.workspaceRoots).toEqual([project, join(dir, "extra")]);
    expect(second.workspaceRoots).toBeUndefined();
  });

  it("names the collision when another client holds the session", async () => {
    const { runner } = build(
      new ScriptedTransport({
        "session/resume": { error: { code: -32021, message: "session in use" } },
      }),
    );
    await expect(runner.start(SESSION, { projectPath: project })).rejects.toMatchObject({
      code: "MUSE_SESSION_ACTIVE",
    });
  });
});

describe("MuseRunner turns (captured from muse 1.5.5)", () => {
  /** Plays the first `n` captured turns, none of which needs an answer. */
  async function played(n: number) {
    const t = build(new ReplayTransport("turns"));
    await t.runner.startFresh({ projectPath: project });
    for (let i = 1; i <= n; i++) {
      t.runner.sendInput(SESSION, `prompt ${i}`);
      await vi.waitFor(() =>
        expect(t.events.filter((e) => e.type === "turn_completed")).toHaveLength(i),
      );
    }
    t.statuses.length = 0;
    t.events.length = 0;
    return t;
  }

  it("goes running and back on Muse's own turn events", async () => {
    const { runner, transport, statuses, events } = build(new ReplayTransport("turns"));
    await runner.startFresh({ projectPath: project });
    statuses.length = 0;
    expect(runner.sendInput(SESSION, "Reply with PONG")).toBe(1);
    // Sending is not evidence that a turn started.
    expect(runner.getSession(SESSION)?.status).toBe("waiting_input");
    await vi.waitFor(() => expect(events.at(-1)?.type).toBe("turn_completed"));

    expect(transport.requests("turn/start")[0]).toMatchObject({
      sessionId: SESSION,
      input: [{ type: "text", text: "Reply with PONG" }],
    });
    expect(statuses.map(step)).toEqual(TURN);
    expect(events[0].type).toBe("turn_started");
    expect(events.at(-1)).toMatchObject({ status: "completed" });
    const text = events.find((e) => e.type === "agent_message").text;
    expect(text).toContain("PONG");
    expect(
      events
        .filter((e) => e.type === "agent_message_delta")
        .map((e) => e.delta)
        .join(""),
    ).toBe(text);
    expect(runner.getSession(SESSION)?.lastOutput).toBe(text);
    expect(runner.getInputHistory(SESSION).map((m) => m.text)).toEqual(["Reply with PONG"]);
  });

  it("keeps streamed reasoning out of the message text", async () => {
    const { runner, transport, events } = build(new ScriptedTransport());
    await runner.startFresh({ projectPath: project } as any);
    const delta = (field: string | undefined, text: string) =>
      transport.emit({
        method: "item/delta",
        params: { sessionId: SESSION, itemId: "i1", field, delta: text },
      });
    delta("summary.0", "thinking");
    delta("text", "a");
    delta(undefined, "b");
    expect(events.map((e) => e.delta)).toEqual(["a", "b"]);
  });

  it("shows a single-choice question as a card and answers it by label", async () => {
    const { runner, transport, statuses, events, gates } = await played(3);
    runner.sendInput(SESSION, "ask me");
    await vi.waitFor(() => expect(gates).toHaveLength(1));
    const [gate] = gates;
    expect(gate.options.map((o: any) => o.index)).toEqual([1, 2]);
    expect(gate.options.map((o: any) => o.label)).toContain("Red");
    // Muse reports `idle` while it waits on the user. The turn is still open.
    expect(statuses.map(step)).toEqual(["running/turn-signal"]);

    runner.sendKeys(SESSION, keyOf(gate, "Red"));
    await vi.waitFor(() => expect(events.at(-1)?.type).toBe("turn_completed"));
    const [answer] = transport.requests("userInput/answer");
    expect(answer.answers).toEqual([{ questionId: expect.any(String), selectedLabel: "Red" }]);
    expect(gates).toEqual([gate, null]);
    expect(statuses.map(step)).toEqual(TURN);
  });

  it("asks for plain text instead of a form no card can show, and stops a turn", async () => {
    const { runner, transport, statuses, events, gates } = await played(3);
    runner.sendInput(SESSION, "ask me");
    await vi.waitFor(() => expect(gates).toHaveLength(1));
    runner.sendKeys(SESSION, keyOf(gates[0], "Red"));
    await vi.waitFor(() => expect(events.at(-1)?.type).toBe("turn_completed"));
    gates.length = 0;

    runner.sendInput(SESSION, "two questions");
    await vi.waitFor(() => expect(transport.requests("userInput/cancel")).toHaveLength(1));
    expect(transport.requests("userInput/cancel")[0].reason).toMatch(/plain text/);
    await vi.waitFor(() =>
      expect(events.filter((e) => e.type === "turn_completed")).toHaveLength(2),
    );
    expect(gates).toEqual([]);

    statuses.length = 0;
    runner.sendInput(SESSION, "count");
    await vi.waitFor(() => expect(runner.getSession(SESSION)?.status).toBe("running"));
    runner.cancel(SESSION);
    await vi.waitFor(() => expect(events.at(-1)?.type).toBe("turn_completed"));
    expect(transport.requests("turn/interrupt")[0].turnId).toBe(events.at(-1).turnId);
    expect(events.at(-1).status).toBe("interrupted");
    expect(statuses.map(step).slice(0, 2)).toEqual(TURN);
  });
});

describe("MuseRunner approvals (captured from muse 1.5.5)", () => {
  it("raises one card per approval and sends the choice that was tapped", async () => {
    const { runner, transport, statuses, events, gates } = build(new ReplayTransport("approvals"));
    await runner.startFresh({ projectPath: project });
    statuses.length = 0;
    const turns = () => events.filter((e) => e.type === "turn_completed").length;

    runner.sendInput(SESSION, "touch a.txt outside");
    await vi.waitFor(() => expect(gates).toHaveLength(1));
    expect(gates[0].detail).toContain("touch");
    expect(gates[0].options.map((o: any) => o.label)).toEqual([
      "Allow once",
      expect.stringMatching(/^Always allow outside the sandbox/),
      "Reject",
    ]);
    expect(runner.getSession(SESSION)?.status).toBe("running");
    runner.sendKeys(SESSION, keyOf(gates[0], "Allow once"));
    await vi.waitFor(() => expect(turns()).toBe(1));
    // The same approval also arrived as `approval/requested`; that is not a second card.
    expect(gates).toEqual([gates[0], null]);

    runner.sendInput(SESSION, "touch b.txt outside");
    await vi.waitFor(() => expect(gates).toHaveLength(3));
    runner.sendKeys(SESSION, keyOf(gates[2], "Reject"));
    await vi.waitFor(() => expect(turns()).toBe(2));
    expect(gates).toEqual([gates[0], null, gates[2], null]);

    const [allow, reject] = transport.requests("approval/decide");
    expect(allow).toMatchObject({
      choiceId: "allow_once",
      requirementId: { approvalId: allow.approvalId, sourceIndex: 0 },
    });
    expect(reject.choiceId).toBe("abort");
    expect(reject.approvalId).not.toBe(allow.approvalId);
    expect(statuses.map(step)).toEqual([...TURN, ...TURN]);
  });

  it("keeps a prompt sent mid-turn as its own turn", async () => {
    const { runner, statuses, events, gates } = build(new ReplayTransport("approvals"));
    await runner.startFresh({ projectPath: project });
    for (const label of ["Allow once", "Reject"]) {
      runner.sendInput(SESSION, "touch");
      await vi.waitFor(() => expect(gates.at(-1)?.options).toBeDefined());
      runner.sendKeys(SESSION, keyOf(gates.at(-1), label));
      await vi.waitFor(() => expect(runner.getSession(SESSION)?.status).toBe("waiting_input"));
    }
    statuses.length = 0;
    events.length = 0;
    runner.sendInput(SESSION, "ONE");
    await vi.waitFor(() => expect(events.some((e) => e.type === "agent_message")).toBe(true));
    runner.sendInput(SESSION, "TWO");
    await vi.waitFor(() =>
      expect(events.filter((e) => e.type === "turn_completed")).toHaveLength(2),
    );
    expect(statuses.map(step).slice(0, 4)).toEqual([...TURN, ...TURN]);
  });
});

describe("MuseRunner cards", () => {
  async function running(replies: Record<string, Reply> = {}) {
    const t = build(new ScriptedTransport(replies));
    await t.runner.startFresh({ projectPath: project });
    t.transport.notify("turn/started", { turnId: "turn-1" });
    return t;
  }
  const decides = (t: ScriptedTransport) => t.requests("approval/decide");

  it("acknowledges the request, or Muse keeps waiting on it", async () => {
    const { transport } = await running();
    transport.ask("approval/request", approval());
    expect(transport.sent.at(-1)).toEqual({ jsonrpc: "2.0", id: 900, result: {} });
  });

  it("gives a second stage its own card, so a late tap cannot approve it", async () => {
    const { runner, transport, gates } = await running();
    transport.ask("approval/request", approval());
    // What Muse 1.5.5 sends once step 1 is answered: a report on that step, then a new request.
    const next = { currentRequirementId: { approvalId: "ap-1", sourceIndex: 1 } };
    const { toolName: _t, rawArgs: _r, ...report } = approval(next);
    transport.notify("approval/updated", { ...report, change: { kind: "stageResolved" } });
    expect(gates).toHaveLength(1);
    transport.ask("approval/request", approval(next));
    // The null is what makes the server mint a new card id: it ignores a gate
    // whose visible text did not change.
    expect(gates).toHaveLength(3);
    expect(gates[1]).toBeNull();
    const [first, , second] = gates;
    expect(keyOf(second, "Allow once")).not.toBe(keyOf(first, "Allow once"));

    expect(() => runner.sendKeys(SESSION, keyOf(first, "Allow once"))).toThrow(/no longer open/);
    expect(decides(transport)).toEqual([]);
    runner.sendKeys(SESSION, keyOf(second, "Allow once"));
    expect(decides(transport)[0].requirementId).toEqual({ approvalId: "ap-1", sourceIndex: 1 });
  });

  it("does not ask again about a step that was just answered", async () => {
    const { runner, transport, gates } = await running();
    transport.ask("approval/request", approval());
    runner.sendKeys(SESSION, keyOf(gates[0], "Allow once"));
    // The other steps needed no answer, so the report still names the answered one.
    transport.notify("approval/updated", { ...approval(), change: { kind: "stageResolved" } });
    expect(gates).toHaveLength(1);
    transport.notify("approval/resolved", { approvalId: "ap-1", turnId: "turn-1" });
    expect(gates.slice(1)).toEqual([null]);
  });

  it("sends a double tap once", async () => {
    const { runner, transport, gates } = await running();
    transport.ask("approval/request", approval());
    const key = keyOf(gates[0], "Allow once");
    runner.sendKeys(SESSION, key);
    expect(() => runner.sendKeys(SESSION, key)).toThrow(/no longer open/);
    expect(decides(transport)).toHaveLength(1);
  });

  it("puts the card back when Muse refuses the answer", async () => {
    const { runner, transport, gates } = await running({
      "approval/decide": { error: { code: -32053, message: "stale" } },
    });
    transport.ask("approval/request", approval());
    runner.sendKeys(SESSION, keyOf(gates[0], "Reject"));
    await vi.waitFor(() => expect(gates).toHaveLength(3));
    expect(gates[1]).toBeNull();
    runner.sendKeys(SESSION, keyOf(gates[2], "Reject"));
    expect(decides(transport)).toHaveLength(2);
  });

  it("holds a second approval until the first is settled", async () => {
    const { transport, gates } = await running();
    transport.ask("approval/request", approval());
    transport.ask(
      "approval/request",
      approval({
        approvalId: "ap-2",
        subject: { kind: "fileAccess", access: "write", path: "/etc/hosts", stages: [] },
        currentRequirementId: { approvalId: "ap-2", sourceIndex: 0 },
      }),
    );
    expect(gates).toHaveLength(1);
    transport.notify("approval/resolved", { approvalId: "ap-1", decision: "approved" });
    expect(gates).toHaveLength(3);
    expect(gates[1]).toBeNull();
    expect(gates[2].detail).toContain("/etc/hosts");
  });

  it("still shows an approval of a kind it does not know", async () => {
    const { transport, gates } = await running();
    transport.ask(
      "approval/request",
      approval({ toolName: "teleport", rawArgs: '{"to":"mars"}', subject: { kind: "newThing" } }),
    );
    expect(gates[0].prompt).toContain("teleport");
    expect(gates[0].detail).toContain("mars");
  });

  it.each([
    [
      "the turn ends",
      (t: ScriptedTransport) =>
        t.notify("turn/completed", { turnId: "turn-1", terminal: "failed", reason: "x" }),
    ],
    ["the process dies", (t: ScriptedTransport) => t.crash(1)],
  ])("closes the card when %s", async (_name, end) => {
    const { runner, transport, gates } = await running();
    transport.ask("approval/request", approval());
    end(transport);
    expect(gates).toHaveLength(2);
    expect(gates[1]).toBeNull();
    expect(() => runner.sendKeys(SESSION, keyOf(gates[0], "Allow once"))).toThrow();
    expect(decides(transport)).toEqual([]);
  });

  it("closes a question Muse timed out by itself", async () => {
    const { transport, gates } = await running();
    transport.ask("userInput/request", {
      userInputId: "ui-1",
      turnId: "turn-1",
      questions: [
        {
          id: "q1",
          header: "Colour",
          question: "Which colour?",
          selection: { mode: "single" },
          options: [
            { label: "Red", description: "warm" },
            { label: "Blue", description: "cold" },
          ],
        },
      ],
    });
    expect(gates[0]).toMatchObject({
      prompt: "Which colour?",
      options: [
        { index: 1, label: "Red", description: "warm" },
        { index: 2, label: "Blue", description: "cold" },
      ],
    });
    transport.notify("userInput/settled", { userInputId: "ui-1", outcome: "timedOut" });
    expect(gates[1]).toBeNull();
  });

  it("does not show a multi-select question as if one answer were enough", async () => {
    const { transport, gates } = await running();
    transport.ask("userInput/request", {
      userInputId: "ui-1",
      turnId: "turn-1",
      questions: [
        {
          id: "q1",
          header: "Colours",
          question: "Which colours?",
          selection: { mode: "multiple" },
          options: [{ label: "Red" }, { label: "Blue" }],
        },
      ],
    });
    // The same question repeats as a notification; it must not be cancelled twice.
    transport.notify("userInput/requested", {
      userInputId: "ui-1",
      turnId: "turn-1",
      questions: transport.sent.length ? [{}, {}] : [],
    });
    expect(gates).toEqual([]);
    expect(transport.requests("userInput/cancel")).toHaveLength(1);
  });

  it("treats Escape as stop and drops any other key", async () => {
    const { runner, transport } = await running();
    const before = transport.sent.length;
    runner.sendKeys(SESSION, "\r");
    runner.sendRawKeys(SESSION, "\x1b[A");
    expect(transport.sent).toHaveLength(before);
    runner.sendRawKeys(SESSION, "\x1b");
    expect(transport.requests("turn/interrupt")[0].turnId).toBe("turn-1");
  });

  it("stops the turn when the app sends Escape as input keys", async () => {
    const { runner, transport } = await running();
    runner.sendKeys(SESSION, "\x1b");
    expect(transport.requests("turn/interrupt")[0].turnId).toBe("turn-1");
  });
});

describe("MuseRunner endings", () => {
  it("shows why a turn failed until the next one starts", async () => {
    const { runner, transport, statuses, events } = build(new ScriptedTransport());
    await runner.startFresh({ projectPath: project });
    transport.notify("turn/started", { turnId: "t1" });
    transport.notify("turn/completed", {
      turnId: "t1",
      terminal: "failed",
      error: { kind: "modelError", message: "model failed after 3 attempts", retryable: true },
    });
    expect(statuses.at(-1)).toMatchObject({
      status: "waiting_input",
      statusSource: "turn-signal",
      failureReason: "model failed after 3 attempts",
    });
    expect(events.at(-1)).toMatchObject({
      status: "failed",
      error: "model failed after 3 attempts",
    });
    transport.notify("turn/started", { turnId: "t2" });
    expect(statuses.at(-1).status).toBe("running");
    expect(statuses.at(-1).failureReason).toBeUndefined();
  });

  it("reports a prompt Muse refused to start", async () => {
    const { runner, transport, statuses } = build(
      new ScriptedTransport({
        "turn/start": { error: { code: -32000, message: "limit reached" } },
      }),
    );
    await runner.startFresh({ projectPath: project });
    runner.sendInput(SESSION, "hi");
    await vi.waitFor(() => expect(statuses.at(-1).failureReason).toBe("limit reached"));
    expect(statuses.at(-1).status).toBe("waiting_input");
    expect(transport.killed).toBeNull();
  });

  it("ignores events that belong to a subagent's own session", async () => {
    const { runner, transport, statuses } = build(new ScriptedTransport());
    await runner.startFresh({ projectPath: project });
    transport.notify("turn/started", { turnId: "t1" });
    statuses.length = 0;
    transport.notify("turn/completed", { sessionId: "child", turnId: "t9", terminal: "completed" });
    expect(statuses).toEqual([]);
    expect(runner.getSession(SESSION)?.status).toBe("running");
  });

  it.each([
    ["the process exits", (t: ScriptedTransport) => t.crash(1)],
    [
      "Muse unloads the session",
      (t: ScriptedTransport) => t.notify("session/closed", { reason: "idle" }),
    ],
  ])("goes idle when %s", async (_name, end) => {
    const { runner, transport, statuses, events } = build(new ScriptedTransport());
    await runner.startFresh({ projectPath: project });
    transport.notify("turn/started", { turnId: "turn-1" });
    transport.notify("turn/completed", { turnId: "turn-1", terminal: "completed" });
    end(transport);
    expect(events.filter((e) => e.type === "turn_completed")).toHaveLength(1);
    expect(statuses.at(-1)).toMatchObject({ status: "idle", statusSource: "process-exit" });
    expect(statuses.at(-1).completedAt).toBeInstanceOf(Date);
    expect(statuses.filter((s) => s.status === "idle")).toHaveLength(1);
    expect(runner.hasSession(SESSION)).toBe(false);
    if (_name !== "the process exits") expect(transport.killed).not.toBeNull();
  });

  it.each([
    ["Muse exits", (_r: MuseRunner, t: ScriptedTransport) => t.crash(1)],
    ["the session is held", (r: MuseRunner) => r.putOnHold(SESSION)],
  ])("ends the open turn once when %s", async (_name, end) => {
    const { runner, transport, events, statuses, gates } = build(new ScriptedTransport());
    await runner.startFresh({ projectPath: project });
    transport.notify("turn/started", { turnId: "turn-1" });
    transport.notify("turn/completed", { turnId: "turn-1", terminal: "completed" });
    transport.notify("turn/started", { turnId: "turn-2" });
    end(runner, transport);
    const after = statuses.length;
    // Muse can still report on its way out.
    transport.notify("turn/completed", { turnId: "turn-2", terminal: "cancelled" });
    transport.notify("turn/started", { turnId: "turn-3" });
    transport.ask("approval/request", approval());
    expect(statuses).toHaveLength(after);
    expect(gates).toEqual([]);
    expect(events.filter((e) => e.type === "turn_completed")).toEqual([
      { type: "turn_completed", turnId: "turn-1", status: "completed" },
      { type: "turn_completed", turnId: "turn-2", status: "interrupted" },
    ]);
  });

  it("closes a turn that is still open when the next one starts, and ignores its late end", async () => {
    const { runner, transport, events, statuses } = build(new ScriptedTransport());
    await runner.startFresh({ projectPath: project });
    transport.notify("turn/started", { turnId: "turn-1" });
    transport.notify("turn/started", { turnId: "turn-2" });
    const before = statuses.length;
    transport.notify("turn/completed", { turnId: "turn-1", terminal: "completed" });
    expect(statuses).toHaveLength(before); // turn-2 is still running, so nothing has finished
    transport.notify("turn/completed", { turnId: "turn-2", terminal: "completed" });
    expect(events).toEqual([
      { type: "turn_started", turnId: "turn-1" },
      { type: "turn_completed", turnId: "turn-1", status: "interrupted" },
      { type: "turn_started", turnId: "turn-2" },
      { type: "turn_completed", turnId: "turn-2", status: "completed" },
    ]);
    expect(statuses.at(-1)?.status).toBe("waiting_input");
  });

  it("takes a turn's card down when the turn closes, whichever way it closes", async () => {
    const { runner, transport, gates } = build(new ScriptedTransport());
    await runner.startFresh({ projectPath: project });
    transport.notify("turn/started", { turnId: "turn-1" });
    transport.ask("approval/request", approval());
    transport.notify("turn/started", { turnId: "turn-2" });
    expect(gates).toEqual([expect.anything(), null]);
    transport.ask("approval/request", approval()); // late, for the closed turn
    transport.notify("turn/completed", { turnId: "turn-1", terminal: "cancelled" });
    expect(gates).toEqual([expect.anything(), null, expect.anything(), null]);
  });

  it("holds a session on request", async () => {
    const { runner, transport, statuses } = build(new ScriptedTransport());
    await runner.startFresh({ projectPath: project });
    runner.putOnHold(SESSION);
    expect(transport.killed).toBe("SIGINT");
    expect(statuses.filter((s) => s.status === "idle").map(step)).toEqual(["idle/shutdown"]);
    expect(() => runner.sendInput(SESSION, "x")).toThrow("Session not found");
  });
});
