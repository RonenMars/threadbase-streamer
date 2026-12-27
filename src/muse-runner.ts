import { randomBytes } from "crypto";
import { realpathSync } from "fs";
import { basename } from "path";
import {
  type AppServerTransport,
  JsonRpcClient,
  spawnAppServerTransport,
} from "./codex-app-server-client";
import { getLogger, type Logger } from "./logger";
import { resolveMuseExe } from "./platform";
import { MUSE_PROVIDER } from "./providers";
import type {
  ManagedSession,
  PTYManagerOptions,
  SessionEvent,
  SessionRunner,
  StartFreshSessionOptions,
  StartSessionOptions,
  UserMessage,
} from "./types";

// Muse Code driven by `muse serve` (JSON-RPC over stdio), not by its terminal UI.
// Status comes only from events Muse emits: no screen, no timers.
// Protocol verified against muse 1.5.5 (see __tests__/fixtures/muse-serve).
// Behaviour and known gaps: docs/compatibility/muse.md.

const INPUT_HISTORY_MAX = 200;

/** The profile that asks before acting. Muse's default lets a model judge decide instead. */
const PERMISSION_PROFILE = ":ask-me";

/** `sessionInUse`: another Muse process is the writer of this session. */
const SESSION_IN_USE = -32021;
/** The `code` on the error `start` throws for it. */
export const MUSE_ACTIVE_WRITER_CODE = "MUSE_SESSION_ACTIVE";

const CARD_KEY = "muse:";
const FORM_REFUSAL =
  "This client cannot show this form. Ask in plain text instead, one question at a time.";

export interface MuseRunnerOptions extends PTYManagerOptions {
  /** Test seam: replaces spawning the real `muse serve`. */
  spawnTransport?: (cwd: string) => AppServerTransport;
}

type Gate = NonNullable<Parameters<NonNullable<PTYManagerOptions["onPermissionChange"]>>[1]>;
type Call = { method: string; params: Record<string, unknown> };

/** Something Muse is waiting on the user for: an approval or a single-choice question. */
interface Card {
  id: string;
  turnId: string;
  prompt: string;
  detail?: string;
  choices: Array<{ label: string; description?: string; call: Call }>;
}

interface Live extends ManagedSession {
  client: JsonRpcClient;
  transport: AppServerTransport;
  turnId: string | null;
  inputHistory: UserMessage[];
  /** Sent with the first prompt after a resume, which cannot carry them itself. */
  resumeRoots: string[] | null;
  /** Open cards in arrival order. Clients show one at a time, so only the first is on screen. */
  cards: Map<string, Card>;
  shown: Card | null;
  /** What each option of the shown card sends. A key that is not here belongs to a closed card. */
  answers: Map<string, Call>;
  keySeq: number;
}

/** Muse refuses any id that is not a UUIDv7, and Node 24 cannot make one. */
function uuidv7(): string {
  const t = Date.now().toString(16).padStart(12, "0");
  const r = randomBytes(10).toString("hex");
  return `${t.slice(0, 8)}-${t.slice(8)}-7${r.slice(0, 3)}-8${r.slice(3, 6)}-${r.slice(6, 18)}`;
}

function approvalCard(p: any): Card {
  const { subject, toolName, rawArgs, currentRequirementId } = p;
  const who = p.subagentOrigin ? "Subagent: " : "";
  const stage = subject.stages?.find(
    (s: any) => s.requirementId?.sourceIndex === currentRequirementId.sourceIndex,
  );
  let prompt = `Allow ${toolName}?`;
  let detail: string | undefined = rawArgs;
  if (subject.kind === "shell") {
    prompt = "Run this command?";
    detail = subject.command ?? rawArgs;
    if (stage?.totalStages > 1) {
      prompt = `Run this command? (step ${stage.position} of ${stage.totalStages})`;
      detail = `${detail}\n\nThis step: ${stage.argv.join(" ")}`;
    }
  } else if (subject.kind === "fileAccess") {
    prompt = `Allow ${subject.access} access to this file?`;
    detail = subject.path;
  } else if (subject.kind === "network") {
    prompt = "Allow this network connection?";
    detail = subject.port ? `${subject.host}:${subject.port}` : subject.host;
  }
  return {
    id: p.approvalId,
    turnId: p.turnId,
    prompt: who + prompt,
    detail,
    choices: p.availableChoices.map((c: any) => ({
      label: c.label,
      description: c.rulePreview,
      call: {
        method: "approval/decide",
        params: {
          sessionId: p.sessionId,
          approvalId: p.approvalId,
          requirementId: currentRequirementId,
          choiceId: c.choiceId,
        },
      },
    })),
  };
}

/** Null for a form: a card carries one answer, so several questions or a multi-select do not fit. */
function questionCard(p: any): Card | null {
  const [q, ...rest] = p.questions;
  if (!q || rest.length > 0 || q.selection.mode !== "single" || !q.options?.length) return null;
  return {
    id: p.userInputId,
    turnId: p.turnId,
    prompt: q.question,
    choices: q.options.map((o: any) => ({
      label: o.label,
      description: o.description,
      call: {
        method: "userInput/answer",
        params: {
          sessionId: p.sessionId,
          userInputId: p.userInputId,
          answers: [{ questionId: q.id, selectedLabel: o.label }],
        },
      },
    })),
  };
}

export class MuseRunner implements SessionRunner {
  private sessions = new Map<string, Live>();
  private log: Logger;

  constructor(private readonly options: MuseRunnerOptions = {}) {
    this.log = options.logger ?? getLogger("muse");
  }

  start(sessionId: string, options: StartSessionOptions): Promise<ManagedSession> {
    const existing = this.sessions.get(sessionId);
    if (existing) return Promise.resolve(this.pub(existing));
    return this.launch(options, options.resumeId ?? sessionId);
  }

  startFresh(options: StartFreshSessionOptions): Promise<ManagedSession> {
    return this.launch(options, null);
  }

  // `model`, `effort` and the permission mode in `options` are not sent: the
  // start handler fills them from the server's Claude defaults.
  private async launch(
    options: StartSessionOptions | StartFreshSessionOptions,
    resumeId: string | null,
  ): Promise<ManagedSession> {
    // Muse refuses a root that is not canonical, and /tmp is a symlink on macOS.
    const roots = [options.projectPath, ...(options.additionalPaths ?? [])].map((p) =>
      realpathSync(p),
    );
    const spawn =
      this.options.spawnTransport ??
      ((cwd) => spawnAppServerTransport(resolveMuseExe(), cwd, ["serve"]));
    const transport = spawn(options.projectPath);
    const holder: { live?: Live } = {};
    // Muse still talks while it shuts down, and nothing it says then may touch the ended session.
    const current = () =>
      holder.live && this.sessions.get(holder.live.id) === holder.live ? holder.live : undefined;
    const client = new JsonRpcClient(transport, {
      onNotification: (method, params) => {
        const s = current();
        if (s) this.onNotification(s, method, params);
      },
      onServerRequest: (method, params, reply) => {
        const s = current();
        if (s) this.onServerRequest(s, method, params, reply);
      },
      onClose: () => holder.live && this.end(holder.live, "process-exit"),
    });
    try {
      await client.request("initialize", {
        clientInfo: { name: "threadbase_streamer", version: "0.0.0" },
      });
      client.notify("initialized");
      const res = resumeId
        ? await client.request("session/resume", {
            commandId: uuidv7(),
            sessionId: resumeId,
            permissionProfile: PERMISSION_PROFILE,
          })
        : await client.request("session/start", {
            commandId: uuidv7(),
            sessionId: uuidv7(),
            workspaceRoots: roots,
            permissionProfile: PERMISSION_PROFILE,
          });
      const live: Live = {
        id: res.session.sessionId,
        provider: MUSE_PROVIDER,
        projectPath: options.projectPath,
        projectName: options.projectName ?? basename(options.projectPath),
        branch: options.branch ?? "",
        status: "waiting_input",
        statusSource: "thread-ready",
        statusUpdatedAt: new Date(),
        startedAt: new Date(),
        completedAt: null,
        promptCount: 0,
        lastOutput: "",
        subStatus: null,
        client,
        transport,
        turnId: null,
        inputHistory: [],
        resumeRoots: resumeId ? roots : null,
        cards: new Map(),
        shown: null,
        answers: new Map(),
        keySeq: 0,
      };
      holder.live = live;
      this.sessions.set(live.id, live);
      this.options.onStatusChange?.(this.pub(live));
      this.options.onReady?.(this.pub(live));
      return this.pub(live);
    } catch (err) {
      transport.kill();
      if ((err as { code?: unknown }).code === SESSION_IN_USE) {
        throw Object.assign(new Error("This Muse session is open in another Muse process"), {
          code: MUSE_ACTIVE_WRITER_CODE,
        });
      }
      throw err;
    }
  }

  sendInput(sessionId: string, input: string): number {
    const s = this.get(sessionId);
    s.promptCount++;
    s.lastActivityAt = new Date();
    const ts = Date.now();
    s.inputHistory.push({ text: input, ts });
    if (s.inputHistory.length > INPUT_HISTORY_MAX) s.inputHistory.shift();
    this.options.onUserMessage?.(s.id, input, ts);
    // Sending is not an observation: running is entered on the turn/started notification.
    s.client
      .request("turn/start", {
        commandId: uuidv7(),
        sessionId,
        input: [{ type: "text", text: input }],
        ...(s.resumeRoots && { workspaceRoots: s.resumeRoots }),
      })
      .then(
        () => {
          s.resumeRoots = null;
        },
        (err) => {
          this.log.warn(`turn/start failed: ${err.message}`, { sessionId });
          if (this.sessions.get(sessionId) !== s) return;
          s.failureReason = err.message;
          this.options.onStatusChange?.(this.pub(s));
        },
      );
    return s.promptCount;
  }

  /** Answers a card. The app's Stop button sends Escape through here, not as a raw key. */
  sendKeys(sessionId: string, keys: string): void {
    const s = this.get(sessionId);
    if (!keys.startsWith(CARD_KEY)) {
      this.sendRawKeys(sessionId, keys);
      return;
    }
    const call = s.answers.get(keys);
    const card = s.shown;
    if (!call || !card) throw new Error("This card is no longer open");
    s.answers.clear(); // a second tap must not answer twice
    s.client.request(call.method, { commandId: uuidv7(), ...call.params }).catch((err) => {
      this.log.warn(`${call.method} failed: ${err.message}`, { sessionId });
      // Muse is still waiting, so the card has to come back answerable.
      if (s.cards.get(card.id) === card) this.putCard(s, { ...card });
    });
  }

  sendRawKeys(sessionId: string, keys: string): void {
    if (keys === "\x1b") this.cancel(sessionId);
  }

  cancel(sessionId: string): void {
    const s = this.get(sessionId);
    if (!s.turnId) return;
    s.client
      .request("turn/interrupt", { commandId: uuidv7(), sessionId, turnId: s.turnId })
      .catch((err) => this.log.warn(`turn/interrupt failed: ${err.message}`, { sessionId }));
  }

  private onServerRequest(
    s: Live,
    method: string,
    params: any,
    reply: (result: unknown) => void,
  ): void {
    if (method === "approval/request") {
      reply({});
      this.putCard(s, approvalCard(params));
    } else if (method === "userInput/request") {
      reply({});
      const card = questionCard(params);
      if (card) {
        this.putCard(s, card);
        return;
      }
      s.client
        .request("userInput/cancel", {
          commandId: uuidv7(),
          sessionId: params.sessionId,
          userInputId: params.userInputId,
          reason: FORM_REFUSAL,
        })
        .catch((err) => this.log.warn(`userInput/cancel failed: ${err.message}`, { id: s.id }));
    }
  }

  private onNotification(s: Live, method: string, params: any): void {
    if (params?.sessionId !== s.id) return;
    const emit = (e: SessionEvent) => this.options.onSessionEvent?.(s.id, e);
    switch (method) {
      case "turn/started":
        this.interruptOpenTurn(s);
        s.turnId = params.turnId;
        s.failureReason = undefined;
        this.setStatus(s, "running");
        emit({ type: "turn_started", turnId: params.turnId });
        break;
      case "turn/completed": {
        const { turnId, terminal } = params;
        this.dropCards(s, (c) => c.turnId === turnId);
        if (turnId !== s.turnId) break; // already closed: its end must not settle the turn after it
        const failed = terminal === "failed";
        const error = failed ? (params.error?.message ?? params.reason) : undefined;
        s.turnId = null;
        if (error) s.failureReason = error;
        this.setStatus(s, "waiting_input");
        emit({
          type: "turn_completed",
          turnId,
          status: failed ? "failed" : terminal === "completed" ? "completed" : "interrupted",
          ...(error && { error }),
        });
        break;
      }
      case "item/delta":
        // Reasoning and tool output stream under other field names.
        if ((params.field ?? "text") === "text") {
          emit({ type: "agent_message_delta", itemId: params.itemId, delta: params.delta });
        }
        break;
      case "item/completed":
        if (params.item.kind === "agentMessage") {
          s.lastOutput = params.item.text;
          emit({ type: "agent_message", itemId: params.item.itemId, text: params.item.text });
        }
        break;
      // `approval/updated` is not handled: it reports a decided step, and a step
      // that still needs an answer comes as its own `approval/request`.
      case "approval/resolved":
        this.dropCards(s, (c) => c.id === params.approvalId);
        break;
      case "userInput/settled":
        this.dropCards(s, (c) => c.id === params.userInputId);
        break;
      case "session/closed":
        // Muse unloads an idle session by itself. History is on disk, so this is a resume away.
        this.end(s, "process-exit");
        s.transport.kill();
        break;
    }
  }

  private putCard(s: Live, card: Card): void {
    s.cards.set(card.id, card);
    this.showFirstCard(s);
  }

  private dropCards(s: Live, gone: (card: Card) => boolean): void {
    for (const card of s.cards.values()) if (gone(card)) s.cards.delete(card.id);
    this.showFirstCard(s);
  }

  private showFirstCard(s: Live): void {
    const next: Card | null = s.cards.values().next().value ?? null;
    if (next === s.shown) return;
    // The server ignores a card whose visible text did not change, so the old one
    // has to close first or the new answers never reach the client.
    if (s.shown) this.options.onPermissionChange?.(s.id, null);
    s.shown = next;
    s.answers.clear();
    if (!next) return;
    const options = next.choices.map(({ label, description, call }, i) => {
      const answerKeys = `${CARD_KEY}${++s.keySeq}`;
      s.answers.set(answerKeys, call);
      return { index: i + 1, label, answerKeys, ...(description && { description }) };
    });
    const gate: Gate = { prompt: next.prompt, detail: next.detail, options };
    this.options.onPermissionChange?.(s.id, gate);
  }

  private setStatus(s: Live, status: "running" | "waiting_input"): void {
    if (s.status === status) return;
    s.status = status;
    s.statusSource = "turn-signal";
    s.statusUpdatedAt = new Date();
    this.options.onStatusChange?.(this.pub(s));
  }

  /** Every turn_started gets one turn_completed, also when Muse reports no end for the turn. */
  private interruptOpenTurn(s: Live): void {
    if (!s.turnId) return;
    const turnId = s.turnId;
    this.dropCards(s, (c) => c.turnId === turnId);
    this.options.onSessionEvent?.(s.id, { type: "turn_completed", turnId, status: "interrupted" });
  }

  private end(s: Live, source: "process-exit" | "shutdown"): void {
    if (this.sessions.get(s.id) !== s) return;
    this.sessions.delete(s.id);
    this.dropCards(s, () => true);
    this.interruptOpenTurn(s);
    s.status = "idle";
    s.statusSource = source;
    s.statusUpdatedAt = new Date();
    s.completedAt = new Date();
    this.options.onStatusChange?.(this.pub(s));
  }

  putOnHold(sessionId: string, signal: NodeJS.Signals = "SIGINT"): void {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    this.end(s, "shutdown"); // first, so the exit callback does not report process-exit
    s.transport.kill(signal);
  }

  killPid(pid: number): void {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // already gone
    }
  }

  dispose(): void {
    const live = [...this.sessions.values()];
    this.sessions.clear();
    for (const s of live) s.transport.kill();
  }

  resize(): void {}
  getOutput(): string {
    return "";
  }
  async getOutputLines(): Promise<string[]> {
    return [];
  }

  getInputHistory(sessionId: string): UserMessage[] {
    return this.sessions.get(sessionId)?.inputHistory ?? [];
  }
  getPid(sessionId: string): number | null {
    return this.sessions.get(sessionId)?.transport.pid ?? null;
  }
  getSession(sessionId: string): ManagedSession | null {
    const s = this.sessions.get(sessionId);
    return s ? this.pub(s) : null;
  }
  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }
  listSessions(): ManagedSession[] {
    return Array.from(this.sessions.values(), (s) => this.pub(s));
  }

  private get(sessionId: string): Live {
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error(`Session not found: ${sessionId}`);
    return s;
  }

  private pub(s: Live): ManagedSession {
    const {
      client: _c,
      transport: _t,
      turnId: _tu,
      inputHistory: _i,
      resumeRoots: _r,
      cards: _ca,
      shown: _s,
      answers: _a,
      keySeq: _k,
      ...session
    } = s;
    return session;
  }
}
