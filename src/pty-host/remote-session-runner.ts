import type { ProviderName } from "../providers";
import type { ReplayLines } from "../pty-shared";
import type {
  ManagedSession,
  PTYManagerOptions,
  SessionRunner,
  StartFreshSessionOptions,
  StartSessionOptions,
  UserMessage,
} from "../types";
import { getBuildId } from "../version";
import {
  encodeMessage,
  type HostEvent,
  type HostFeatures,
  type HostHeartbeatState,
  type HostMessage,
  type HostRequest,
  type HostRequestBody,
  type HostSession,
  type HostTransport,
  type InputHistoryResult,
  isHostEvent,
  LineDecoder,
  PTY_HOST_PROTOCOL_VERSION,
  type ReplayResult,
  reviveSession,
  type StatusResult,
  type SubscribeResult,
} from "./protocol";

export class PtyHostProtocolMismatchError extends Error {
  constructor(
    readonly hostVersion: number,
    readonly streamerVersion: number,
  ) {
    super(
      `pty-host protocol ${hostVersion} is incompatible with streamer protocol ${streamerVersion}`,
    );
    this.name = "PtyHostProtocolMismatchError";
  }
}

/** An idle host from another build was shut down; the caller starts its own. */
export class PtyHostStaleBuildError extends Error {
  constructor(
    readonly hostBuild: string | null,
    readonly streamerBuild: string,
  ) {
    super(`pty-host build ${hostBuild ?? "unknown"} is not streamer build ${streamerBuild}`);
    this.name = "PtyHostStaleBuildError";
  }
}

export const HOST_HEARTBEAT_INTERVAL_MS = 10_000;
export const HOST_HEARTBEAT_REQUEST_TIMEOUT_MS = 5_000;
export const HOST_SHUTDOWN_REQUEST_TIMEOUT_MS = 1_000;

/**
 * `SessionRunner` backed by an out-of-process pty-host (plan Phase 6a).
 *
 * `LiveSessionManager` selects this runner at boot when the `ptyHost` feature
 * flag is enabled; the default-off path keeps the in-process runners.
 *
 * **The mirror is the whole design problem.** `SessionRunner` is mostly
 * synchronous — `hasSession`, `getPid`, `listSessions`, `getOutput` and
 * `sendInput` all return values, not promises — and they are called from
 * request handlers that cannot await a socket round-trip. So the runner keeps a
 * local copy of session state, seeded by `status` on connect and kept current
 * by pushed events. Reads answer from the mirror; only mutations and the two
 * genuinely async methods cross the wire.
 *
 * The consequence worth stating: a mirror can be stale, and the honest failure
 * for a stale mirror is the same one an in-process runner gives for an unknown
 * session — throw. It must never invent a session, and it must never answer
 * "no such session" for one the host is holding, which is why `status` is
 * awaited before the runner is handed out (see `connect`).
 */
export class RemoteSessionRunner implements SessionRunner {
  private transport: HostTransport;
  private options: PTYManagerOptions;
  private decoder = new LineDecoder();
  private nextRequestId = 1;
  private pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (err: Error) => void;
      timeout: ReturnType<typeof setTimeout> | null;
    }
  >();

  /** The mirror. Rebuilt wholesale by `status`, patched by events. */
  private sessions = new Map<string, ManagedSession>();
  /** Ring buffers, fed by `output` events so `getOutput` stays synchronous. */
  private output = new Map<string, string>();
  private inputHistory = new Map<string, UserMessage[]>();
  /** Fixed for a session's lifetime, so only spawn and status carry it. */
  private pids = new Map<string, number | null>();
  private closed = false;
  /**
   * Called once, with the sessions the host was holding, when the connection
   * drops without `dispose()` having asked for it: the host process is gone and
   * its agents with it. Without this the mirror kept listing them as live.
   */
  onConnectionLost: ((lost: ManagedSession[]) => void) | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatInFlight = false;

  /**
   * The only supported way to build one: a runner whose mirror has not been
   * seeded yet would answer `hasSession` with a confident, wrong `false` for
   * every session the host is holding — which reads as "the agent is gone" and
   * routes the user to start a new one.
   */
  static async connect(
    transport: HostTransport,
    options: PTYManagerOptions = {},
    features?: HostFeatures,
  ): Promise<RemoteSessionRunner> {
    const runner = new RemoteSessionRunner(transport, options);
    const status = await runner.readStatus();
    // The runners (submit timing, turn detection) live in the host, and a host
    // outlives every deploy, so one from another build keeps running the code a
    // release replaced. An unknown streamer build (a source run) compares nothing.
    const streamerBuild = getBuildId();
    const hostBuild = status.build ?? null;
    const otherBuild = streamerBuild !== null && hostBuild !== streamerBuild;
    const incompatible = status.protocolVersion !== PTY_HOST_PROTOCOL_VERSION;
    // Replacing a host ends its sessions, so only an idle one goes.
    if (incompatible || (otherBuild && status.sessions.length === 0)) {
      try {
        await runner.request({ type: "shutdown-host" }, HOST_SHUTDOWN_REQUEST_TIMEOUT_MS);
      } catch (err) {
        options.logger?.warn("[pty-host] incompatible host did not acknowledge shutdown", {
          event: "pty_host.shutdown_failed",
          err,
        });
      } finally {
        runner.dispose();
      }
      if (!incompatible) throw new PtyHostStaleBuildError(hostBuild, streamerBuild as string);
      throw new PtyHostProtocolMismatchError(status.protocolVersion, PTY_HOST_PROTOCOL_VERSION);
    }
    if (otherBuild) {
      options.logger?.warn(
        `[pty-host] attached to a host from another build (${hostBuild ?? "unknown"}); its ${status.sessions.length} session(s) keep running that build's code until they end`,
        {
          event: "pty_host.build_mismatch",
          hostBuild,
          streamerBuild,
          sessions: status.sessions.length,
        },
      );
    }
    // A host outlives a streamer restart, so a flag changed since it started
    // does not reach its sessions until it is replaced.
    const hostFeatures = status.features;
    if (
      features &&
      hostFeatures &&
      (hostFeatures.codexAppServer !== features.codexAppServer ||
        hostFeatures.claudeTurnHooks !== features.claudeTurnHooks)
    ) {
      options.logger?.warn(
        "[pty-host] attached to a host started with other feature flags; they apply once it is replaced",
        { event: "pty_host.flags_mismatch", hostFeatures, streamerFeatures: features },
      );
    }
    const subscribed = (await runner.request({ type: "subscribe" })) as SubscribeResult;
    runner.refreshMirror(status);
    runner.restorePromptSnapshots({
      ...status,
      promptSnapshots: subscribed.promptSnapshots ?? status.promptSnapshots,
    });
    return runner;
  }

  private constructor(transport: HostTransport, options: PTYManagerOptions) {
    this.transport = transport;
    this.options = options;
    transport.onLine((line) => this.handleLine(line));
    transport.onClose(() => this.handleClose());
  }

  // ─── Transport plumbing ──────────────────────────────────────────

  private handleLine(line: string): void {
    for (const complete of this.decoder.push(line)) {
      let message: HostMessage;
      try {
        message = JSON.parse(complete) as HostMessage;
      } catch {
        // A malformed line is the host's bug, not a reason to tear down every
        // live session. Drop it and keep reading.
        this.options.logger?.warn("[pty-host] dropped unparseable message", {
          event: "pty_host.bad_message",
        });
        continue;
      }
      if (isHostEvent(message)) {
        this.handleEvent(message);
        continue;
      }
      const waiter = this.pending.get(message.id);
      if (!waiter) continue;
      this.pending.delete(message.id);
      if (waiter.timeout) clearTimeout(waiter.timeout);
      if (message.ok) waiter.resolve(message.result);
      else {
        const error = new Error(message.error);
        waiter.reject(message.code ? Object.assign(error, { code: message.code }) : error);
      }
    }
  }

  /**
   * Fail every in-flight request when the socket drops.
   *
   * Without this each one stays pending forever and the caller — a session
   * start, an input write — hangs rather than erroring. PR 9 adds reconnection;
   * until then a dropped host is a hard failure that says so.
   */
  private handleClose(): void {
    if (this.closed) return;
    this.closed = true;
    this.stopHeartbeat();
    const err = new Error("pty-host connection closed");
    for (const waiter of this.pending.values()) {
      if (waiter.timeout) clearTimeout(waiter.timeout);
      waiter.reject(err);
    }
    this.pending.clear();
    const lost = [...this.sessions.values()];
    this.sessions = new Map();
    this.onConnectionLost?.(lost);
  }

  private request(body: HostRequestBody, timeoutMs?: number): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error("pty-host connection closed"));
    const id = this.nextRequestId++;
    return new Promise((resolve, reject) => {
      const timeout =
        timeoutMs === undefined
          ? null
          : setTimeout(() => {
              if (!this.pending.delete(id)) return;
              reject(new Error(`${body.type} timed out after ${timeoutMs}ms`));
            }, timeoutMs);
      timeout?.unref?.();
      this.pending.set(id, { resolve, reject, timeout });
      this.transport.send(encodeMessage({ ...body, id } as HostRequest));
    });
  }

  /**
   * Fire-and-forget for the synchronous parts of `SessionRunner`.
   *
   * `sendKeys`, `cancel`, `killPid` and `putOnHold` all return void, so there is
   * no channel to report a failure through even if we waited for one. The
   * response is still consumed — an unhandled rejection would take the process
   * down over a keystroke that failed to land.
   */
  private fireAndForget(body: HostRequestBody): void {
    this.request(body).catch((err) => {
      this.options.logger?.warn("[pty-host] request failed", {
        event: "pty_host.request_failed",
        type: body.type,
        err,
      });
    });
  }

  private async readStatus(): Promise<StatusResult> {
    return (await this.request({ type: "status" })) as StatusResult;
  }

  private refreshMirror(status: StatusResult): void {
    this.sessions = new Map();
    this.pids = new Map();
    for (const entry of status.sessions) {
      const session = reviveSession(entry.session);
      this.sessions.set(session.id, session);
      this.pids.set(session.id, entry.pid);
    }
  }

  private restorePromptSnapshots(status: StatusResult): void {
    for (const snapshot of status.promptSnapshots ?? []) {
      if (snapshot.kind === "permission") {
        this.options.onPermissionChange?.(snapshot.sessionId, snapshot.gate, snapshot.occurrenceId);
      } else {
        this.options.onLiveQuestion?.(
          snapshot.sessionId,
          snapshot.questions,
          snapshot.occurrenceId,
        );
      }
    }
  }

  async heartbeat(
    state: HostHeartbeatState,
    timeoutMs: number = HOST_HEARTBEAT_REQUEST_TIMEOUT_MS,
  ): Promise<void> {
    await this.request({ type: "heartbeat", ...state }, timeoutMs);
  }

  startHeartbeat(
    getState: () => HostHeartbeatState,
    intervalMs: number = HOST_HEARTBEAT_INTERVAL_MS,
  ): void {
    this.stopHeartbeat();
    const send = () => {
      if (this.closed || this.heartbeatInFlight) return;
      this.heartbeatInFlight = true;
      void Promise.resolve()
        .then(() => this.heartbeat(getState()))
        .catch((err) => {
          if (this.closed) return;
          this.options.logger?.warn("[pty-host] heartbeat failed", {
            event: "pty_host.heartbeat_failed",
            err,
          });
        })
        .finally(() => {
          this.heartbeatInFlight = false;
        });
    };
    send();
    this.heartbeatTimer = setInterval(send, intervalMs);
    this.heartbeatTimer.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  // ─── Events ──────────────────────────────────────────────────────

  private handleEvent(event: HostEvent): void {
    switch (event.event) {
      case "output": {
        this.output.set(event.sessionId, (this.output.get(event.sessionId) ?? "") + event.data);
        this.options.onOutput?.(event.sessionId, event.data);
        break;
      }
      case "status-change": {
        const session = reviveSession(event.session);
        if (session.status === "idle" && session.completedAt != null) {
          this.sessions.delete(session.id);
          this.pids.delete(session.id);
          this.output.delete(session.id);
          this.inputHistory.delete(session.id);
        } else {
          this.mirrorSession(session);
        }
        this.options.onStatusChange?.(session);
        break;
      }
      case "ready": {
        const session = reviveSession(event.session);
        this.mirrorSession(session);
        this.options.onReady?.(session);
        break;
      }
      case "permission-change":
        this.options.onPermissionChange?.(event.sessionId, event.gate, event.occurrenceId);
        break;
      case "phase-change":
        this.options.onPhaseChange?.(event.sessionId, event.phase);
        break;
      case "prompt-suggestion-change":
        this.options.onPromptSuggestionChange?.(event.sessionId, event.text);
        break;
      case "live-question":
        this.options.onLiveQuestion?.(event.sessionId, event.questions, event.occurrenceId);
        break;
      case "live-question-gone":
        this.options.onLiveQuestionGone?.(event.sessionId);
        break;
      case "user-message": {
        const history = this.inputHistory.get(event.sessionId) ?? [];
        history.push({ text: event.text, ts: event.ts });
        this.inputHistory.set(event.sessionId, history);
        this.options.onUserMessage?.(event.sessionId, event.text, event.ts);
        break;
      }
      case "session-event":
        this.options.onSessionEvent?.(event.sessionId, event.sessionEvent);
        break;
      case "exit": {
        // Drop it from the mirror, matching what the in-process runners do on
        // exit — `handleExit` deletes from their map, which is what makes a
        // held session read as absent rather than as `status: "idle"`.
        this.sessions.delete(event.sessionId);
        this.pids.delete(event.sessionId);
        this.output.delete(event.sessionId);
        this.inputHistory.delete(event.sessionId);
        break;
      }
    }
  }

  // ─── SessionRunner ───────────────────────────────────────────────

  async start(sessionId: string, options: StartSessionOptions): Promise<ManagedSession> {
    const provider = (options as { provider?: ProviderName }).provider ?? "claude-code";
    return this.adopt(await this.request({ type: "spawn", provider, sessionId, options }));
  }

  async startFresh(options: StartFreshSessionOptions): Promise<ManagedSession> {
    const provider = (options as { provider?: ProviderName }).provider ?? "claude-code";
    return this.adopt(await this.request({ type: "spawn", provider, sessionId: null, options }));
  }

  // A session's promptCount only grows. The host reports `running` before it
  // counts the prompt, so that event is behind the mirror, and a send while
  // running gets no later event to correct it. Keeping the higher number keeps
  // the /input reply equal to the host's, which input_not_submitted names.
  private mirrorSession(session: ManagedSession): void {
    const known = this.sessions.get(session.id)?.promptCount ?? 0;
    session.promptCount = Math.max(session.promptCount, known);
    this.sessions.set(session.id, session);
  }

  /**
   * Take a spawn answer into the mirror.
   *
   * The pid lands here and nowhere else in the live path: `recordSessionSpawn`
   * reads it immediately after start to write the durable registry row, and a
   * null there costs the next boot its ability to probe whether the agent
   * outlived us.
   */
  private adopt(raw: unknown): ManagedSession {
    const entry = raw as HostSession;
    const session = reviveSession(entry.session);
    this.sessions.set(session.id, session);
    this.pids.set(session.id, entry.pid);
    return session;
  }

  /**
   * Returns the mirror's promptCount, optimistically incremented.
   *
   * The interface is synchronous, so there is no way to return the host's
   * authoritative count. The increment matches what an in-process runner does
   * for the same call. See mirrorSession() for how later events merge with it.
   */
  sendInput(sessionId: string, input: string): number {
    const session = this.requireSession(sessionId);
    this.fireAndForget({ type: "write", sessionId, input });
    session.promptCount += 1;
    return session.promptCount;
  }

  sendKeys(sessionId: string, keys: string): void {
    this.requireSession(sessionId);
    this.fireAndForget({ type: "keys", sessionId, keys });
  }

  sendRawKeys(sessionId: string, keys: string): void {
    this.requireSession(sessionId);
    this.fireAndForget({ type: "raw_keys", sessionId, keys });
  }

  resize(sessionId: string, cols: number, rows: number): void {
    // No requireSession: unlike keys, a resize for a session that just exited
    // is meaningless rather than wrong, and SIGWINCH races exit by nature.
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || rows < 1) return;
    this.fireAndForget({ type: "resize", sessionId, cols, rows });
  }

  cancel(sessionId: string): void {
    this.fireAndForget({ type: "cancel", sessionId });
  }

  killPid(pid: number): void {
    this.fireAndForget({ type: "kill", pid });
  }

  // ponytail: `signal` is accepted for interface parity but not forwarded —
  // the "kill" wire message has no signal field (PTY_HOST_PROTOCOL_VERSION 6),
  // so a host-backed session always gets the host's existing SIGINT hold
  // regardless of what's asked for. Bump the protocol if a forced SIGKILL
  // needs to reach a session running under `ptyHost` (off by default).
  putOnHold(sessionId: string, _signal: NodeJS.Signals = "SIGINT", cause?: string): void {
    this.fireAndForget({ type: "kill", sessionId, hold: true, ...(cause ? { cause } : {}) });
    // Matches PTYManager.putOnHold, which deletes from its map — a held session
    // must read as absent from the runner, not as an idle one it still owns.
    this.sessions.delete(sessionId);
    this.pids.delete(sessionId);
  }

  getOutput(sessionId: string): string {
    this.requireSession(sessionId);
    return this.output.get(sessionId) ?? "";
  }

  async getOutputLines(sessionId: string, maxLines: number): Promise<string[]> {
    const result = (await this.request({ type: "replay", sessionId, maxLines })) as ReplayResult;
    // The host renders from the xterm screen it owns; seed the local ring buffer
    // from the same answer so a reconnecting streamer's getOutput is not empty.
    if (typeof result.output === "string") this.output.set(sessionId, result.output);
    return result.lines;
  }

  async getReplayLines(sessionId: string, maxLines: number): Promise<ReplayLines> {
    const result = (await this.request({
      type: "replay",
      sessionId,
      maxLines,
      archive: true,
    })) as ReplayResult;
    if (typeof result.output === "string") this.output.set(sessionId, result.output);
    return { lines: result.lines, archivedLineCount: result.archivedLineCount ?? 0 };
  }

  /**
   * Synchronous, so it answers from the mirror rather than the host.
   *
   * Seeded lazily: `user-message` events append as they arrive, and a session
   * this streamer did not start has none until `hydrateInputHistory` fetches
   * them. Empty is the same answer an in-process runner gives for an unknown
   * session, so a caller cannot tell "none yet" from "not fetched" — which is
   * why the fetch is explicit rather than hidden behind this getter.
   */
  getInputHistory(sessionId: string): UserMessage[] {
    return this.inputHistory.get(sessionId) ?? [];
  }

  /** Pull a session's recorded messages from the host into the mirror. */
  async hydrateInputHistory(sessionId: string): Promise<UserMessage[]> {
    const result = (await this.request({
      type: "input-history",
      sessionId,
    })) as InputHistoryResult;
    this.inputHistory.set(sessionId, result.history);
    return result.history;
  }

  getPid(sessionId: string): number | null {
    return this.pids.get(sessionId) ?? null;
  }

  getSession(sessionId: string): ManagedSession | null {
    return this.sessions.get(sessionId) ?? null;
  }

  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  listSessions(): ManagedSession[] {
    return [...this.sessions.values()];
  }

  /**
   * Drops this streamer's connection and nothing else.
   *
   * Emphatically NOT the in-process `dispose()`, which signals every child. The
   * entire point of the host is that its PTYs outlive the streamer, so tearing
   * them down here would spend the feature to implement a method name.
   */
  dispose(): void {
    // A connection we drop on purpose is not a loss.
    this.onConnectionLost = null;
    this.handleClose();
    this.transport.close();
  }

  private requireSession(sessionId: string): ManagedSession {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    return session;
  }
}
