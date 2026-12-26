import { basename } from "path";
import { CodexAppServerRunner } from "./codex-app-server-runner";
import { CodexPtyRunner } from "./codex-pty-runner";
import { CopilotPtyRunner } from "./copilot-pty-runner";
import { CursorPtyRunner } from "./cursor-pty-runner";
import { GrokBuildPtyRunner } from "./grok-build-pty-runner";
import { MuseRunner } from "./muse-runner";
import { locateProviderExe } from "./platform";
import { readGitBranch } from "./process-discovery";
import {
  CLAUDE_CODE_PROVIDER,
  CODEX_CLI_PROVIDER,
  COPILOT_PROVIDER,
  CURSOR_PROVIDER,
  commandNameForProvider,
  GROK_BUILD_PROVIDER,
  MUSE_PROVIDER,
  type ProviderName,
} from "./providers";
import type { HostFeatures, HostHeartbeatState, HostTransport } from "./pty-host/protocol";
import { RemoteSessionRunner } from "./pty-host/remote-session-runner";
import { PTYManager } from "./pty-manager";
import type { ReplayLines } from "./pty-shared";
import type {
  ManagedSession,
  PTYManagerOptions,
  SessionRunner,
  StartForkSessionOptions,
  StartFreshSessionOptions,
  StartSessionOptions,
  UserMessage,
} from "./types";

// No client sends `branch`, so every managed session used to persist ''. Read it
// from the checkout the agent runs in; a caller-supplied value still wins.
async function withGitBranch<T extends { projectPath: string; branch?: string }>(
  options: T,
): Promise<T> {
  return { ...options, branch: options.branch || (await readGitBranch(options.projectPath)) };
}

/** What every other writer gets while a multi-question form is being answered. */
export const INPUT_LOCKED_MESSAGE =
  "The streamer is answering a question in this session; try again in a moment";

export class LiveSessionManager {
  private inputLocks = new Set<string>();
  private runners: Map<ProviderName, SessionRunner>;
  private remoteRunner: RemoteSessionRunner | null = null;
  private options: PTYManagerOptions;
  /** The flags this manager was built with; a pty-host reports them in `status`. */
  readonly features: HostFeatures;
  private disposed = false;
  private remoteLostHandler: ((lost: ManagedSession[]) => void) | null = null;

  constructor(
    options: PTYManagerOptions = {},
    flags: { codexAppServer?: boolean; claudeTurnHooks?: boolean } = {},
  ) {
    this.options = options;
    this.features = {
      codexAppServer: flags.codexAppServer === true,
      claudeTurnHooks: flags.claudeTurnHooks === true,
    };
    this.runners = new Map<ProviderName, SessionRunner>([
      [CLAUDE_CODE_PROVIDER, new PTYManager(options, { claudeTurnHooks: flags.claudeTurnHooks })],
      [
        CODEX_CLI_PROVIDER,
        flags.codexAppServer ? new CodexAppServerRunner(options) : new CodexPtyRunner(options),
      ],
      [CURSOR_PROVIDER, new CursorPtyRunner(options)],
      [COPILOT_PROVIDER, new CopilotPtyRunner(options)],
      [GROK_BUILD_PROVIDER, new GrokBuildPtyRunner(options)],
      [MUSE_PROVIDER, new MuseRunner(options)],
    ]);
  }

  async useRemoteRunner(transport: HostTransport): Promise<ManagedSession[]> {
    const remote = await RemoteSessionRunner.connect(transport, this.options, this.features);
    remote.onConnectionLost = this.remoteLostHandler;
    await Promise.all(
      remote.listSessions().map((session) => remote.hydrateInputHistory(session.id)),
    );
    for (const runner of this.runners.values()) runner.dispose();
    this.remoteRunner = remote;
    return remote.listSessions();
  }

  /** Called when the pty-host dies under a live streamer; set before `useRemoteRunner`. */
  onRemoteLost(handler: (lost: ManagedSession[]) => void): void {
    this.remoteLostHandler = handler;
  }

  isRemote(): boolean {
    return this.remoteRunner !== null;
  }

  startRemoteHeartbeat(getState: () => HostHeartbeatState): void {
    this.remoteRunner?.startHeartbeat(getState);
  }

  async start(
    sessionId: string,
    options: StartSessionOptions & { provider?: ProviderName },
  ): Promise<ManagedSession> {
    this.assertNotDisposed();
    const provider = options.provider ?? CLAUDE_CODE_PROVIDER;
    const runner = this.assertSupportedProvider(provider, options.projectPath);
    this.assertProviderInstalled(provider);
    return runner.start(sessionId, await withGitBranch(options));
  }

  async startFresh(
    options: StartFreshSessionOptions & { provider?: ProviderName },
  ): Promise<ManagedSession> {
    this.assertNotDisposed();
    const provider = options.provider ?? CLAUDE_CODE_PROVIDER;
    const runner = this.assertSupportedProvider(provider, options.projectPath);
    this.assertProviderInstalled(provider);
    return runner.startFresh(await withGitBranch(options));
  }

  /**
   * Fork an existing conversation into a new session. Only runners that
   * implement a native fork verb (Codex `fork`, Grok Build `--fork`) answer;
   * there is no safe generic fallback — a silent downgrade to resume would
   * attach to the very writer the caller is trying to leave alone.
   */
  async startFork(
    options: StartForkSessionOptions & { provider?: ProviderName },
  ): Promise<ManagedSession> {
    this.assertNotDisposed();
    const provider = options.provider ?? CODEX_CLI_PROVIDER;
    const runner = this.remoteRunner ?? this.runners.get(provider);
    const startFork = runner && "startFork" in runner ? runner.startFork : undefined;
    if (!startFork) {
      const err = new Error(
        this.remoteRunner
          ? "Forking is not supported while sessions are hosted by the pty-host"
          : `Forking is not supported for ${provider} sessions`,
      );
      (err as Error & { statusCode?: number }).statusCode = 501;
      throw err;
    }
    this.assertProviderInstalled(provider);
    return startFork.call(runner, await withGitBranch(options));
  }

  sendInput(sessionId: string, input: string): number {
    return this.writableRunner(sessionId).sendInput(sessionId, input);
  }

  sendKeys(sessionId: string, keys: string): void {
    this.writableRunner(sessionId).sendKeys(sessionId, keys);
  }

  sendRawKeys(sessionId: string, keys: string): void {
    this.writableRunner(sessionId).sendRawKeys(sessionId, keys);
  }

  resize(sessionId: string, cols: number, rows: number): void {
    this.writableRunner(sessionId).resize(sessionId, cols, rows);
  }

  isInputLocked(sessionId: string): boolean {
    return this.inputLocks.has(sessionId);
  }

  /** Makes the caller the only writer to this session until it calls release. */
  lockInput(sessionId: string) {
    this.writableRunner(sessionId);
    this.inputLocks.add(sessionId);
    return {
      sendKeys: (keys: string) => this.runnerFor(sessionId).sendKeys(sessionId, keys),
      sendRawKeys: (keys: string) => this.runnerFor(sessionId).sendRawKeys(sessionId, keys),
      resize: (cols: number, rows: number) =>
        this.runnerFor(sessionId).resize(sessionId, cols, rows),
      release: () => {
        this.inputLocks.delete(sessionId);
      },
    };
  }

  private writableRunner(sessionId: string): SessionRunner {
    if (this.inputLocks.has(sessionId)) throw new Error(INPUT_LOCKED_MESSAGE);
    return this.runnerFor(sessionId);
  }

  cancel(sessionId: string): void {
    this.runnerFor(sessionId).cancel(sessionId);
  }

  killPid(pid: number): void {
    for (const runner of this.activeRunners()) {
      runner.killPid(pid);
    }
  }

  // putOnHold tolerates an unknown sessionId (PTYManager.putOnHold is a no-op
  // when the session isn't in its map), so — unlike the other session-keyed
  // methods — route to the owning runner when found, otherwise broadcast to
  // every runner rather than throwing; this matches the pre-extraction
  // behavior of delegating straight through with no existence check.
  putOnHold(sessionId: string, signal: NodeJS.Signals = "SIGINT", cause?: string): void {
    for (const runner of this.activeRunners()) {
      if (runner.hasSession(sessionId) || runner.getSession(sessionId)) {
        runner.putOnHold(sessionId, signal, cause);
        return;
      }
    }
    for (const runner of this.activeRunners()) {
      runner.putOnHold(sessionId, signal, cause);
    }
  }

  // Tolerates an unknown sessionId and a runner without the method, like
  // putOnHold: a transcript line can outlive its session.
  settleFromTranscript(sessionId: string, lines: string[]): void {
    for (const runner of this.activeRunners()) {
      if (runner.hasSession(sessionId)) runner.settleFromTranscript?.(sessionId, lines);
    }
  }

  getOutput(sessionId: string): string {
    return this.runnerFor(sessionId).getOutput(sessionId);
  }

  getOutputLines(sessionId: string, maxLines: number): Promise<string[]> {
    return this.runnerFor(sessionId).getOutputLines(sessionId, maxLines);
  }

  async getReplayLines(sessionId: string, maxLines: number): Promise<ReplayLines> {
    const runner = this.activeRunners().find((r) => r.hasSession(sessionId));
    if (runner?.getReplayLines) return runner.getReplayLines(sessionId, maxLines);
    // Through this.getOutputLines, not the runner's: a runner without an
    // archive, or a session no runner holds a PTY for, answers exactly what
    // the replay sent before the archive existed.
    return { lines: await this.getOutputLines(sessionId, maxLines), archivedLineCount: 0 };
  }

  getInputHistory(sessionId: string): UserMessage[] {
    return this.runnerFor(sessionId).getInputHistory(sessionId);
  }

  getSession(sessionId: string): ManagedSession | null {
    for (const runner of this.activeRunners()) {
      const session = runner.getSession(sessionId);
      if (session) return session;
    }
    return null;
  }

  // Scans rather than using runnerFor(): the registry records a pid on a
  // best-effort basis, so an unknown session must return null rather than
  // throw the way the input-routing methods do.
  getPid(sessionId: string): number | null {
    for (const runner of this.activeRunners()) {
      const pid = runner.getPid(sessionId);
      if (pid != null) return pid;
    }
    return null;
  }

  hasSession(sessionId: string): boolean {
    for (const runner of this.activeRunners()) {
      if (runner.hasSession(sessionId)) return true;
    }
    return false;
  }

  listSessions(): ManagedSession[] {
    return this.activeRunners().flatMap((runner) => runner.listSessions());
  }

  // A start that was already awaiting (a boot auto-resume, a request racing
  // shutdown) would otherwise spawn after dispose() and leave a child nothing
  // will ever kill, whose exit then writes through a closed registry handle.
  private assertNotDisposed(): void {
    if (this.disposed) throw new Error("Session manager is shut down; not starting a session");
  }

  dispose(): void {
    this.disposed = true;
    for (const runner of this.activeRunners()) {
      runner.dispose();
    }
  }

  // Look up which runner owns a session. Only one runner exists today, so
  // this is a linear scan across hasSession()/getSession() rather than a
  // separate session→provider index — see task-1-brief.md.
  private runnerFor(sessionId: string): SessionRunner {
    for (const runner of this.activeRunners()) {
      if (runner.hasSession(sessionId) || runner.getSession(sessionId)) return runner;
    }
    throw new Error(`Session not found: ${sessionId}`);
  }

  /**
   * Refuse before spawning when the provider's CLI is not on this machine.
   *
   * Without this the spawn "succeeds": on POSIX execvp fails inside the forked
   * child, so a session appears, exits ~12ms later with code 1 and no output,
   * and the caller is told only that it "exited before becoming ready" — or,
   * on the Claude resume path, is told nothing at all, since that path answers
   * 200 before the process has had a chance to die. Every start route funnels
   * through here, so one check covers start, resume, adopt and fork.
   *
   * 503, not 500: the request was well-formed and the fault is this machine's
   * environment. `code` is what mobile branches on (it reads `errBody.code`),
   * and `PROVIDER_NOT_INSTALLED` is a remediation string it already knows.
   */
  private assertProviderInstalled(provider: ProviderName): void {
    if (locateProviderExe(provider) !== null) return;
    // Written to be read by a person, not parsed: mobile shows `error` verbatim
    // in its "Failed to start" alert, so it names the command to install and
    // the other thing that produces this — a CLI the streamer's PATH cannot
    // see, which is the usual shape under launchd/Task Scheduler.
    const command = commandNameForProvider(provider);
    const err = new Error(
      `The ${command} command was not found on this server. Install the ${provider} CLI, ` +
        "or make sure it is on the PATH the streamer runs with.",
    );
    (err as Error & { statusCode?: number; code?: string }).statusCode = 503;
    (err as Error & { statusCode?: number; code?: string }).code = "PROVIDER_NOT_INSTALLED";
    throw err;
  }

  private assertSupportedProvider(provider: ProviderName, projectPath: string): SessionRunner {
    if (this.remoteRunner) return this.remoteRunner;
    const runner = this.runners.get(provider);
    if (runner) return runner;
    const err = new Error(
      `Live ${provider} sessions are not implemented yet for ${basename(projectPath)}`,
    );
    (err as Error & { statusCode?: number }).statusCode = 501;
    throw err;
  }

  private activeRunners(): SessionRunner[] {
    return this.remoteRunner ? [this.remoteRunner] : [...this.runners.values()];
  }
}
