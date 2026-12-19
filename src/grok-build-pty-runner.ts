import { randomUUID } from "crypto";
import { basename } from "path";
import { getLogger, type Logger } from "./logger";
import { clearGrokBuildExeCache, killPty, resolveGrokBuildExe } from "./platform";
import { GROK_BUILD_PROVIDER } from "./providers";
import {
  createScreen,
  type InternalSession,
  loadPty,
  PTY_COLS,
  PTY_ROWS,
  type ReplayLines,
  readReplayLines,
  refuseIfDisposed,
  stripAnsi,
  trimOutputBuffer,
} from "./pty-shared";
import type {
  ManagedSession,
  PTYManagerOptions,
  SessionRunner,
  StartForkSessionOptions,
  StartFreshSessionOptions,
  StartSessionOptions,
  StatusSource,
  UserMessage,
} from "./types";

const OUTPUT_BUFFER_MAX = 65536;
const INPUT_HISTORY_MAX = 50;
const GROK_READY_FALLBACK_MS = 8_000;
const GROK_SUBMIT_DELAY_MS = 16;
const GROK_SUBMIT_STALE_MS = 2_000;

/**
 * Grok Build TUI (`grok`) live-v1 runner.
 *
 * Spawn flags are from Grok Build 2.0.25 `--help` (Grok Build TUI), not Cursor
 * `--workspace`/`--trust` and not Codex `resume`/`fork` subcommands. Fresh
 * sessions pass `--session-id`. Resume is `--resume <id>`. Fork is `--fork
 * <id>`. Extra directories are `--add-dir`. The system prompt is
 * `--system-prompt`. `--always-approve` is never passed.
 *
 * The TUI has not been captured, so there is no gate scraper, no turn signal,
 * and no borrowed Cursor `ctrl+c to stop` detector. Boot settles on an 8s
 * fallback; a submit with no further evidence settles as submit-stale. Input
 * is queued until that first ready so it is not flushed into a half-painted
 * screen.
 */
export class GrokBuildPtyRunner implements SessionRunner {
  private sessions = new Map<string, InternalSession>();
  private startPromises = new Map<string, Promise<ManagedSession>>();
  private disposed = false;
  private log: Logger;
  private pendingReady = new Set<string>();
  private queuedInputs = new Map<string, string[]>();
  private readyFallbackTimers = new Map<string, NodeJS.Timeout>();
  private submitWatchTimers = new Map<string, NodeJS.Timeout>();

  constructor(private options: PTYManagerOptions = {}) {
    this.log = options.logger ?? getLogger();
  }

  async start(sessionId: string, options: StartSessionOptions): Promise<ManagedSession> {
    refuseIfDisposed(this.disposed);
    const existing = this.sessions.get(sessionId);
    if (existing) return toPublicSession(existing);
    const inFlight = this.startPromises.get(sessionId);
    if (inFlight) return inFlight;
    const promise = this.launch(
      sessionId,
      ["--resume", options.resumeId ?? sessionId],
      options,
    ).finally(() => this.startPromises.delete(sessionId));
    this.startPromises.set(sessionId, promise);
    return promise;
  }

  async startFresh(options: StartFreshSessionOptions): Promise<ManagedSession> {
    refuseIfDisposed(this.disposed);
    const id = randomUUID();
    const extra: string[] = ["--session-id", id];
    if (options.systemPrompt) extra.push("--system-prompt", options.systemPrompt);
    return this.launch(id, extra, options);
  }

  async startFork(options: StartForkSessionOptions): Promise<ManagedSession> {
    refuseIfDisposed(this.disposed);
    const id = randomUUID();
    return this.launch(id, ["--fork", options.forkFromId, "--session-id", id], options);
  }

  private async launch(
    sessionId: string,
    sessionArgs: string[],
    options: StartSessionOptions & { systemPrompt?: string },
  ): Promise<ManagedSession> {
    const nodePty = await loadPty();
    refuseIfDisposed(this.disposed);
    const args = ["--cwd", options.projectPath, ...sessionArgs];
    for (const dir of options.additionalPaths ?? []) {
      args.push("--add-dir", dir);
    }
    if (options.model) args.push("--model", options.model);
    if (options.effort) args.push("--reasoning-effort", options.effort);
    if (options.permissionMode) args.push("--permission-mode", options.permissionMode);
    let proc: ReturnType<typeof nodePty.spawn>;
    try {
      proc = nodePty.spawn(resolveGrokBuildExe(), args, {
        name: "xterm-256color",
        cols: PTY_COLS,
        rows: PTY_ROWS,
        cwd: options.projectPath,
        env: process.env as Record<string, string>,
      });
    } catch (err) {
      clearGrokBuildExeCache();
      throw err;
    }
    const session: InternalSession = {
      id: sessionId,
      provider: GROK_BUILD_PROVIDER,
      projectPath: options.projectPath,
      ...(options.additionalPaths?.length && { additionalPaths: options.additionalPaths }),
      projectName: options.projectName ?? basename(options.projectPath),
      branch: options.branch ?? "",
      status: "running",
      statusSource: "spawn",
      statusUpdatedAt: new Date(),
      startedAt: new Date(),
      completedAt: null,
      promptCount: 0,
      lastOutput: "",
      process: proc,
      outputBuffer: Buffer.alloc(0),
      screen: createScreen(),
      inputHistory: [],
    };
    this.sessions.set(sessionId, session);
    this.pendingReady.add(sessionId);
    this.armReadyFallback(sessionId);
    proc.onData((data: string) => {
      if (this.sessions.get(sessionId)?.process !== proc) return;
      session.outputBuffer = Buffer.concat([session.outputBuffer, Buffer.from(data)]);
      session.outputBuffer = trimOutputBuffer(session.outputBuffer, OUTPUT_BUFFER_MAX);
      session.screen.write(data);
      session.lastOutput = stripAnsi(data);
      session.lastActivityAt = new Date();
      this.options.onOutput?.(sessionId, data);
    });
    proc.onExit(({ exitCode }: { exitCode: number }) => {
      if (this.sessions.get(sessionId)?.process !== proc) return;
      if (exitCode !== 0 && Date.now() - session.startedAt.getTime() < 2000) {
        session.failureCode = "instant_exit";
        session.failureReason = `Grok Build process exited immediately (code ${exitCode}).`;
      }
      this.pendingReady.delete(sessionId);
      this.finish(session, "process-exit");
    });
    return toPublicSession(session);
  }

  private armReadyFallback(sessionId: string): void {
    const prev = this.readyFallbackTimers.get(sessionId);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      this.readyFallbackTimers.delete(sessionId);
      const session = this.sessions.get(sessionId);
      if (session?.status !== "running" || !this.pendingReady.has(sessionId)) return;
      this.markReady(session, "timeout-fallback", "fallback:timeout");
    }, GROK_READY_FALLBACK_MS);
    timer.unref?.();
    this.readyFallbackTimers.set(sessionId, timer);
  }

  private markReady(session: InternalSession, source: StatusSource, reason: string): void {
    const id = session.id;
    this.clearSubmitWatch(id);
    const first = this.pendingReady.delete(id);
    session.status = "waiting_input";
    session.statusSource = source;
    session.statusUpdatedAt = new Date();
    this.log.info(`[grok.ready] ${id.slice(0, 8)} ${reason}`, {
      event: "grok.ready",
      sessionId: id,
      reason,
    });
    this.options.onStatusChange?.(toPublicSession(session));
    if (first) this.options.onReady?.(toPublicSession(session));
    this.flushQueuedInputs(id);
  }

  private flushQueuedInputs(sessionId: string): void {
    if (this.pendingReady.has(sessionId)) return;
    const queue = this.queuedInputs.get(sessionId);
    if (!queue?.length) return;
    this.queuedInputs.delete(sessionId);
    const session = this.sessions.get(sessionId);
    if (!session) return;
    const fire = () => {
      const input = queue.shift();
      if (input === undefined || this.sessions.get(sessionId) !== session) return;
      this.writeSubmit(session, input, () => setTimeout(fire, GROK_SUBMIT_DELAY_MS));
    };
    fire();
  }

  private requireSession(id: string): InternalSession {
    const session = this.sessions.get(id);
    if (!session) throw new Error(`Session not found: ${id}`);
    return session;
  }

  sendInput(id: string, input: string): number {
    const session = this.requireSession(id);
    if (session.status === "idle") {
      throw new Error(`Session is idle (no active PTY): ${id}`);
    }
    session.lastActivityAt = new Date();
    session.promptCount++;
    if (this.pendingReady.has(id)) {
      const queue = this.queuedInputs.get(id) ?? [];
      queue.push(input);
      this.queuedInputs.set(id, queue);
      return session.promptCount;
    }
    this.writeSubmit(session, input);
    return session.promptCount;
  }

  private writeSubmit(session: InternalSession, input: string, onSubmitted?: () => void): void {
    const id = session.id;
    if (session.status === "waiting_input") {
      session.status = "running";
      session.statusSource = "user-input";
      session.statusUpdatedAt = new Date();
      this.options.onStatusChange?.(toPublicSession(session));
    }
    const ts = Date.now();
    session.inputHistory.push({ text: input, ts });
    if (session.inputHistory.length > INPUT_HISTORY_MAX) session.inputHistory.shift();
    this.options.onUserMessage?.(id, input, ts);
    session.process.write(input);
    const submit = setTimeout(() => {
      if (this.sessions.get(id) === session) session.process.write("\r");
      this.armSubmitWatch(id);
      onSubmitted?.();
    }, GROK_SUBMIT_DELAY_MS);
    submit.unref?.();
  }

  private armSubmitWatch(id: string): void {
    this.clearSubmitWatch(id);
    const timer = setTimeout(() => {
      this.submitWatchTimers.delete(id);
      const session = this.sessions.get(id);
      if (session?.status !== "running") return;
      if (session.statusSource !== "user-input") return;
      this.markReady(session, "quiet-fallback", "submit-stale");
    }, GROK_SUBMIT_STALE_MS);
    timer.unref?.();
    this.submitWatchTimers.set(id, timer);
  }

  private clearSubmitWatch(id: string): void {
    const timer = this.submitWatchTimers.get(id);
    if (timer) clearTimeout(timer);
    this.submitWatchTimers.delete(id);
  }

  sendKeys(id: string, keys: string): void {
    this.sendRawKeys(id, keys);
    const session = this.sessions.get(id);
    if (session?.status === "waiting_input") {
      session.status = "running";
      session.statusSource = "user-input";
      session.statusUpdatedAt = new Date();
      this.options.onStatusChange?.(toPublicSession(session));
      this.armSubmitWatch(id);
    }
  }

  sendRawKeys(id: string, keys: string): void {
    const session = this.requireSession(id);
    if (session.status === "idle") throw new Error(`Session is idle (no active PTY): ${id}`);
    session.process.write(keys);
    session.lastActivityAt = new Date();
  }

  resize(id: string, cols: number, rows: number): void {
    const session = this.sessions.get(id);
    if (!session || !Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || rows < 1)
      return;
    try {
      session.process.resize(cols, rows);
      session.screen.resize(cols, rows);
    } catch {
      /* An exit can race the resize. */
    }
  }

  cancel(id: string): void {
    this.requireSession(id).process.kill("SIGINT");
  }

  killPid(pid: number): void {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      /* Already gone. */
    }
  }

  putOnHold(id: string, signal: NodeJS.Signals = "SIGINT"): void {
    const session = this.sessions.get(id);
    if (!session) return;
    this.pendingReady.delete(id);
    this.queuedInputs.delete(id);
    this.finish(session, "shutdown");
    try {
      killPty(session.process, signal);
    } catch {
      /* Already gone. */
    }
  }

  private finish(session: InternalSession, source: "shutdown" | "process-exit"): void {
    this.sessions.delete(session.id);
    this.pendingReady.delete(session.id);
    this.queuedInputs.delete(session.id);
    this.clearSubmitWatch(session.id);
    const ready = this.readyFallbackTimers.get(session.id);
    if (ready) clearTimeout(ready);
    this.readyFallbackTimers.delete(session.id);
    session.status = "idle";
    session.statusSource = source;
    session.statusUpdatedAt = new Date();
    session.completedAt = new Date();
    session.screen.dispose();
    this.options.onStatusChange?.(toPublicSession(session));
  }

  getOutput(id: string): string {
    return this.requireSession(id).outputBuffer.toString("utf-8");
  }

  async getOutputLines(id: string, maxLines: number): Promise<string[]> {
    const session = this.requireSession(id);
    await new Promise<void>((resolve) => session.screen.write("", resolve));
    const buffer = session.screen.buffer.active;
    const lines: string[] = [];
    for (let y = 0; y < buffer.length; y++)
      lines.push(buffer.getLine(y)?.translateToString(true) ?? "");
    while (lines.at(-1) === "") lines.pop();
    return lines.slice(-maxLines);
  }

  async getReplayLines(id: string, maxLines: number): Promise<ReplayLines> {
    return readReplayLines(this.requireSession(id).screen, maxLines);
  }

  getInputHistory(id: string): UserMessage[] {
    return this.sessions.get(id)?.inputHistory ?? [];
  }

  getPid(id: string): number | null {
    return this.sessions.get(id)?.process.pid ?? null;
  }

  getSession(id: string): ManagedSession | null {
    const session = this.sessions.get(id);
    return session ? toPublicSession(session) : null;
  }

  hasSession(id: string): boolean {
    return this.sessions.has(id);
  }

  listSessions(): ManagedSession[] {
    return [...this.sessions.values()].map(toPublicSession);
  }

  dispose(): void {
    this.disposed = true;
    for (const session of [...this.sessions.values()]) this.putOnHold(session.id, "SIGTERM");
  }
}

function toPublicSession(s: InternalSession): ManagedSession {
  return {
    id: s.id,
    provider: s.provider ?? GROK_BUILD_PROVIDER,
    projectPath: s.projectPath,
    ...(s.additionalPaths?.length && { additionalPaths: s.additionalPaths }),
    projectName: s.projectName,
    branch: s.branch,
    status: s.status,
    startedAt: s.startedAt,
    completedAt: s.completedAt,
    promptCount: s.promptCount,
    lastOutput: s.lastOutput,
    statusSource: s.statusSource,
    statusUpdatedAt: s.statusUpdatedAt,
    lastActivityAt: s.lastActivityAt,
    ...(s.failureCode != null && { failureCode: s.failureCode }),
    ...(s.failureReason != null && { failureReason: s.failureReason }),
    subStatus: null,
  };
}
