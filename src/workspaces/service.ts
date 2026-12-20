import { createHash, randomUUID } from "crypto";
import { stat } from "fs/promises";
import { resolveBrowsePath } from "../browse";
import type { ClaudeFlagValues } from "../claude-flags";
import { freshTerminalArgv, handoffArgv } from "../handoff/command";
import { getLogger } from "../logger";
import { locateProviderExe } from "../platform";
import { CLAUDE_CODE_PROVIDER, CODEX_CLI_PROVIDER } from "../providers";
import type { Principal } from "../services/security/capabilities";
import {
  codexRolloutIdForPid,
  readClaudeSessionRegistry,
} from "../services/sessions/processSessionIds";
import {
  directArgv,
  parseTmuxVersion,
  readTmuxVersion,
  TmuxError,
  tmuxVersionSupported,
} from "../tmux/client";
import { listTopology } from "../tmux/pane-inventory";
import { processStartToken, readProcessTable } from "../tmux/process-table";
import { capturePane, type PaneScreen } from "../tmux/screen";
import { canonicalizeProjectPath } from "../utils/canonicalizeProjectPath";
import type { WorkspacesConfig } from "./config";
import { type ConfirmationKind, ConfirmationTokens, impactHash } from "./confirmations";
import { type HostSupport, hostSupport } from "./host";
import { approvedForLaunch, profileSummary, resolveProfileCwd } from "./launch-profiles";
import { ManagedServer, windowNameFor } from "./managed-server";
import { type Observation, reconcileWorkspace } from "./reconciler";
import type { OperationRow, WorkspaceScope, WorkspacesRepository } from "./repository";
import type {
  ImpactPane,
  ImpactPreview,
  PaneLaunch,
  PaneRole,
  PaneRow,
  RunRow,
  WorkspaceRecord,
  WorkspaceSnapshot,
  WorkspaceSummary,
} from "./types";

const log = getLogger("workspaces");

/** Pilot limits from spec §11; code, not config, until they are benchmarked. */
export const MAX_ACTIVE_WORKSPACES = 10;
export const MAX_WORKSPACE_NAME = 80;
/** List and get reuse an inventory younger than this instead of asking tmux again. */
export const REFRESH_MIN_INTERVAL_MS = 2_000;
/** Open panes per workspace (spec §11). */
export const MAX_PANES_PER_WORKSPACE = 12;

export type WorkspaceErrorCode =
  | "NOT_CONFIGURED"
  | "UNSUPPORTED_HOST"
  | "TMUX_VERSION_UNSUPPORTED"
  | "TMUX_UNAVAILABLE"
  | "DEVICE_CREDENTIAL_REQUIRED"
  | "WORKSPACE_NOT_GRANTED"
  | "GRANTS_UNAVAILABLE"
  | "INVALID_REQUEST"
  | "PROJECT_PATH_INVALID"
  | "WORKSPACE_LIMIT"
  | "OPERATION_CONFLICT"
  | "OPERATION_IN_PROGRESS"
  | "OUTCOME_UNKNOWN"
  | "WORKSPACE_NOT_FOUND"
  // phase 2
  | "WORKSPACE_STALE"
  | "WORKSPACE_NOT_ACTIVE"
  | "WORKSPACE_NOT_VERIFIED"
  | "PANE_NOT_FOUND"
  | "PANE_NOT_OWNED"
  | "PANE_LIMIT"
  | "PROCESS_STILL_RUNNING"
  | "NOT_RESTARTABLE"
  | "PROFILE_NOT_APPROVED"
  | "PROVIDER_UNSUPPORTED"
  | "AGENT_NOT_FOUND"
  | "LAUNCH_ARGV_UNSAFE"
  | "CONVERSATION_BUSY"
  | "CONVERSATION_NOT_FOUND"
  | "CONVERSATION_PROJECT_MISMATCH"
  | "RESUME_UNAVAILABLE"
  | "CONFIRMATION_REQUIRED"
  | "CONFIRMATION_EXPIRED"
  | "OPERATION_NOT_FOUND";

export type Result<T> =
  | { ok: true; status: number; body: T }
  | {
      ok: false;
      status: number;
      code: WorkspaceErrorCode;
      reason?: string;
      /** The workspace's current revision, on a WORKSPACE_STALE answer. */
      revision?: number;
    };

function fail<T>(status: number, code: WorkspaceErrorCode, reason?: string): Result<T> {
  return { ok: false, status, code, ...(reason && { reason }) };
}

/** What a remote client may ask a new pane to run. Never argv, never a path. */
export type LaunchSpec =
  | { kind: "approved-profile"; profileId: string; revision: number }
  | {
      kind: "agent";
      provider: string;
      resumeConversationId?: string;
      model?: string;
      effort?: string;
    };

export interface LaunchRequest {
  operationId: string;
  expectedRevision: number;
  role?: PaneRole;
  label: string;
  launch: LaunchSpec;
  placement?: { kind: "new-window"; name?: string };
}

export interface PaneMutationResponse {
  operationId: string;
  paneId: string;
  runId?: string;
  workspace: WorkspaceSnapshot;
}

export interface RestartRequest {
  operationId: string;
  expectedRevision: number;
}

export interface ConfirmedRequest {
  operationId: string;
  confirmationToken: string;
}

export interface ScreenResponse extends PaneScreen {
  paneId: string;
  runId?: string;
  processState: RunRow["state"];
}

/**
 * The existing resume collision probe, injected (it lives with the session
 * handlers). Absent, a resume into a workspace pane is refused, never
 * attempted unchecked.
 */
export type ConversationGuard = (input: {
  provider: typeof CLAUDE_CODE_PROVIDER | typeof CODEX_CLI_PROVIDER;
  conversationId: string;
  projectPath: string;
}) => Promise<
  | { ok: true }
  | {
      ok: false;
      code: "CONVERSATION_BUSY" | "CONVERSATION_NOT_FOUND" | "CONVERSATION_PROJECT_MISMATCH";
      reason?: string;
    }
>;

type AgentProvider = typeof CLAUDE_CODE_PROVIDER | typeof CODEX_CLI_PROVIDER;

const MODEL = /^[A-Za-z0-9._[\]-]{1,64}$/;
const EFFORT = /^[a-z]{1,16}$/;

/** Exact conversation evidence for a pid, as process discovery reads it. */
async function defaultConversationForPid(
  provider: AgentProvider,
  pid: number,
): Promise<string | null> {
  if (provider === CODEX_CLI_PROVIDER) return codexRolloutIdForPid(pid);
  return (await readClaudeSessionRegistry(pid))?.sessionId ?? null;
}

/** The pane's process and every descendant still alive. */
async function defaultProcessCount(panePid: number): Promise<number> {
  const table = await readProcessTable();
  if (!table.has(panePid)) return 0;
  const children = new Map<number, number[]>();
  for (const row of table.values()) {
    const list = children.get(row.ppid) ?? [];
    list.push(row.pid);
    children.set(row.ppid, list);
  }
  let count = 0;
  const stack = [panePid];
  const seen = new Set<number>();
  while (stack.length > 0 && count < 10_000) {
    const pid = stack.pop() as number;
    if (seen.has(pid)) continue;
    seen.add(pid);
    count++;
    stack.push(...(children.get(pid) ?? []));
  }
  return count;
}

export interface CreateRequest {
  operationId: string;
  name: string;
  projectPath: string;
}

export interface CreateResponse {
  operationId: string;
  workspace: WorkspaceSnapshot;
}

export interface WorkspaceServiceDeps {
  config: () => WorkspacesConfig | null;
  repo: () => WorkspacesRepository | null;
  browseRoot: () => string | null;
  unrestrictedBrowse?: () => boolean;
  host?: () => HostSupport;
  /** Injectable for tests. */
  server?: (config: WorkspacesConfig) => ManagedServer;
  versionCheck?: (tmuxPath: string) => Promise<boolean>;
  startToken?: (pid: number) => Promise<string | null>;
  now?: () => number;
  // phase 2
  /** The server-wide Claude flags, so a pane gets what the streamer's own sessions get. */
  claudeFlags?: () => ClaudeFlagValues | undefined;
  /** Default Claude model/effort when the request names none (`spawnFlagOverrides`). */
  agentDefaults?: () => { model?: string; effort?: string };
  locateAgent?: (provider: AgentProvider) => string | null;
  conversationGuard?: ConversationGuard;
  conversationForPid?: (provider: AgentProvider, pid: number) => Promise<string | null>;
  processCount?: (panePid: number) => Promise<number>;
  capture?: (server: ManagedServer, paneId: `%${number}`) => Promise<PaneScreen>;
}

export function sessionNameFor(workspaceId: string): string {
  return `tbw-${workspaceId.replace(/-/g, "").slice(0, 12)}`;
}

function requestHash(req: CreateRequest, principalId: string): string {
  return createHash("sha256")
    .update(JSON.stringify(["create", principalId, req.name, req.projectPath]))
    .digest("hex");
}

/** Whether this logical pane is, provably, the tmux pane we launched it into. */
export function paneVerified(rec: WorkspaceRecord, pane: PaneRow): boolean {
  const w = rec.workspace;
  return (
    !w.stale &&
    (w.state === "active" || w.state === "degraded") &&
    !!pane.tmuxPaneId &&
    !!w.serverGeneration &&
    pane.serverGeneration === w.serverGeneration &&
    !w.drift.some((d) => d.paneId === pane.id)
  );
}

function paneCapabilities(rec: WorkspaceRecord, pane: PaneRow) {
  const verified = paneVerified(rec, pane);
  const run = rec.runs.get(pane.id);
  const dead = run?.state === "exited" || run?.state === "failed";
  return {
    screen: verified,
    restart: verified && dead && pane.launch !== null,
    close: verified,
    // Terminal input is phase 5 (the companion Connect live safety model).
    input: false,
  };
}

export function toSnapshot(rec: WorkspaceRecord): WorkspaceSnapshot {
  const w = rec.workspace;
  const usable = !w.stale && (w.state === "active" || w.state === "degraded");
  return {
    id: w.id,
    name: w.name,
    projectPath: w.projectPath,
    ownership: w.ownership,
    state: w.state,
    revision: w.revision,
    stale: w.stale,
    observedAt: w.observedAt == null ? null : new Date(w.observedAt).toISOString(),
    drift: w.drift,
    capabilities: {
      launch: usable && rec.panes.length < MAX_PANES_PER_WORKSPACE,
      // A degraded workspace holds something we cannot vouch for; stop refuses it.
      stop: !w.stale && w.state === "active",
      restore: false,
      rearrange: false,
      attachDesktop: false,
    },
    windows: rec.windows.map((win) => ({
      id: win.id,
      name: win.name,
      panes: rec.panes
        .filter((p) => p.windowId === win.id)
        .map((p) => {
          const run = rec.runs.get(p.id);
          return {
            id: p.id,
            role: p.role,
            label: p.label,
            ...(run && { runId: run.id }),
            // A pane written before its launch was dispatched has no run yet.
            processState: run?.state ?? (p.tmuxPaneId ? "unbound" : "starting"),
            ...(run?.exitCode != null && { exitCode: run.exitCode }),
            ...(run?.provider &&
              run.conversationId && {
                conversation: { provider: run.provider, id: run.conversationId },
              }),
            capabilities: paneCapabilities(rec, p),
          };
        }),
    })),
  };
}

/**
 * Workspace lifecycle, phase 1: create, list, get, and reconciliation.
 *
 * Every tmux mutation here is `new-session` plus the marker options it sets.
 * Nothing restarts, kills or relaunches: reconciliation only reads, and a
 * workspace whose processes are gone is shown as stopped, not recreated.
 */
export class WorkspaceService {
  private servers = new Map<string, ManagedServer>();
  private versionOk = new Map<string, Promise<boolean>>();
  private lastRefresh = 0;
  private refreshing: Promise<void> | null = null;
  /** Serialises everything that writes workspace rows. */
  private chain: Promise<unknown> = Promise.resolve();
  readonly confirmations: ConfirmationTokens;

  constructor(private readonly deps: WorkspaceServiceDeps) {
    this.confirmations = new ConfirmationTokens(() => this.now());
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn);
    this.chain = run.catch(() => {});
    return run;
  }

  host(): HostSupport {
    return (this.deps.host ?? hostSupport)();
  }

  private server(config: WorkspacesConfig): ManagedServer {
    if (this.deps.server) return this.deps.server(config);
    const key = `${config.tmuxPath}\u0000${config.socketPath}`;
    let s = this.servers.get(key);
    if (!s) {
      s = new ManagedServer({ tmuxPath: config.tmuxPath, socketPath: config.socketPath });
      this.servers.set(key, s);
    }
    return s;
  }

  private versionSupported(tmuxPath: string): Promise<boolean> {
    if (this.deps.versionCheck) return this.deps.versionCheck(tmuxPath);
    let p = this.versionOk.get(tmuxPath);
    if (!p) {
      p = readTmuxVersion(tmuxPath).then(
        (out) => tmuxVersionSupported(parseTmuxVersion(out)),
        () => false,
      );
      this.versionOk.set(tmuxPath, p);
    }
    return p;
  }

  /** `/api/info`'s view: whether this server can offer workspaces, and why not. */
  async capability(): Promise<{ supported: boolean; reason?: string; persistence: string }> {
    const host = this.host();
    if (!host.supported)
      return { supported: false, reason: host.reason, persistence: host.persistence };
    const config = this.deps.config();
    if (!config)
      return { supported: false, reason: "NOT_CONFIGURED", persistence: host.persistence };
    if (!(await this.versionSupported(config.tmuxPath))) {
      return {
        supported: false,
        reason: "TMUX_VERSION_UNSUPPORTED",
        persistence: host.persistence,
      };
    }
    return { supported: true, persistence: host.persistence };
  }

  /** Device principals holding a local grant only; the shared API key names no device. */
  authorize(principal: Principal | undefined, scope: WorkspaceScope): Result<null> {
    if (principal?.kind !== "device" || !principal.deviceId) {
      return fail(403, "DEVICE_CREDENTIAL_REQUIRED");
    }
    const repo = this.deps.repo();
    if (!repo) return fail(503, "GRANTS_UNAVAILABLE");
    return repo.hasScope(principal.deviceId, scope)
      ? { ok: true, status: 200, body: null }
      : fail(403, "WORKSPACE_NOT_GRANTED");
  }

  // ── inventory ─────────────────────────────────────────────────────────────

  private async observe(config: WorkspacesConfig): Promise<Observation> {
    const server = this.server(config);
    try {
      const live = await server.identify();
      if (!live) return { kind: "absent" };
      const topo = await listTopology(server.exec, server.socketPath);
      const tokenFor = this.deps.startToken ?? processStartToken;
      const pids = [...new Set(topo.panes.filter((p) => !p.dead).map((p) => p.panePid))];
      const tokens = await Promise.all(pids.map((pid) => tokenFor(pid).catch(() => null)));
      return {
        kind: "live",
        server: live,
        sessions: topo.sessions,
        panes: topo.panes,
        startTokens: new Map(pids.map((pid, i) => [pid, tokens[i]])),
      };
    } catch (err) {
      if (err instanceof TmuxError && err.code === "TMUX_NO_SERVER") return { kind: "absent" };
      log.warn("workspaces.inventory_failed", {
        code: err instanceof TmuxError ? err.code : "error",
      });
      return { kind: "unreachable" };
    }
  }

  /**
   * One inventory pass over the managed server, applied to every workspace.
   * Called at boot, on list/get (throttled), and after a create. Never creates
   * a server and never touches a process: see `reconcileWorkspace`.
   */
  refresh(opts: { force?: boolean } = {}): Promise<void> {
    if (!opts.force && this.now() - this.lastRefresh < REFRESH_MIN_INTERVAL_MS) {
      return Promise.resolve();
    }
    if (this.refreshing) return this.refreshing;
    this.refreshing = this.serial(() => this.refreshNow()).finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private async refreshNow(): Promise<void> {
    const config = this.deps.config();
    const repo = this.deps.repo();
    if (!config || !repo) return;
    await this.recoverPendingCreates(config, repo);
    const ids = repo.liveWorkspaceIds();
    if (ids.length === 0) {
      this.lastRefresh = this.now();
      return;
    }
    const obs = await this.observe(config);
    const now = this.now();
    for (const id of ids) {
      const rec = repo.getRecord(id);
      if (!rec) continue;
      const { record, changed: topologyChanged } = reconcileWorkspace(rec, obs, now);
      const bound = await this.bindConversations(record);
      const changed = topologyChanged || bound;
      repo.saveRecord(record, changed, now);
      if (changed) {
        log.info("workspaces.reconciled", {
          workspaceId: id,
          state: record.workspace.state,
          drift: record.workspace.drift.map((d) => d.kind),
        });
      }
    }
    this.lastRefresh = this.now();
  }

  /**
   * A create whose process ended mid-flight (crash, kill) left an operation
   * `pending`. Settle it by looking for the exact session name it would have
   * made; bind it if the server holds it, otherwise record that nothing came
   * up. Never re-runs the create.
   */
  private async recoverPendingCreates(config: WorkspacesConfig, repo: WorkspacesRepository) {
    if (this.inFlight.size > 0) return;
    for (const op of repo.pendingOperations()) {
      if (!op.workspaceId) continue;
      if (op.kind === "create") {
        await this.settleUncertainCreate(config, repo, op.operationId, op.workspaceId);
      } else {
        await this.settleUncertainMutation(config, repo, op);
      }
    }
  }

  /**
   * Agent runs are bound to a conversation only on exact process evidence,
   * the same that process discovery uses: Claude's session registry entry for
   * the pid, Codex's one open rollout. A pane's pid is the agent's own
   * (`env` execs it), so no tree walk is involved. Reads only; returns
   * whether any link changed. A conversation can change under a live run
   * (Claude's /clear), so a Claude link is re-read each pass.
   */
  private async bindConversations(rec: WorkspaceRecord): Promise<boolean> {
    let changed = false;
    const lookup = this.deps.conversationForPid ?? defaultConversationForPid;
    for (const pane of rec.panes) {
      if (pane.launch?.kind !== "agent") continue;
      const run = rec.runs.get(pane.id);
      if (run?.state !== "running" || run.pid == null) continue;
      if (pane.launch.provider === CODEX_CLI_PROVIDER && run.conversationId) continue;
      const id = await lookup(pane.launch.provider, run.pid).catch(() => null);
      if (id && id !== run.conversationId) {
        run.conversationId = id;
        changed = true;
        log.info("workspaces.conversation_bound", {
          workspaceId: rec.workspace.id,
          paneId: pane.id,
          runId: run.id,
        });
      }
    }
    return changed;
  }

  private readonly inFlight = new Set<string>();

  // ── create ────────────────────────────────────────────────────────────────

  async create(
    principal: Principal | undefined,
    req: CreateRequest,
  ): Promise<Result<CreateResponse>> {
    const auth = this.authorize(principal, "control");
    if (!auth.ok) return auth;
    const principalId = principal?.deviceId as string;
    const host = this.host();
    if (!host.supported) return fail(409, "UNSUPPORTED_HOST", host.reason);
    const config = this.deps.config();
    if (!config) return fail(503, "NOT_CONFIGURED");
    if (!(await this.versionSupported(config.tmuxPath))) {
      return fail(503, "TMUX_VERSION_UNSUPPORTED");
    }
    const repo = this.deps.repo() as WorkspacesRepository;

    const browseRoot = this.deps.browseRoot();
    if (!browseRoot) return fail(400, "PROJECT_PATH_INVALID", "NO_BROWSE_ROOT");
    let projectPath: string;
    try {
      projectPath = canonicalizeProjectPath(
        await resolveBrowsePath(
          browseRoot,
          req.projectPath,
          this.deps.unrestrictedBrowse?.() ?? false,
        ),
      );
      if (!(await stat(projectPath)).isDirectory()) throw new Error("not a directory");
    } catch {
      return fail(400, "PROJECT_PATH_INVALID");
    }

    return this.serial(async () => {
      const hash = requestHash({ ...req, projectPath }, principalId);
      const existing = repo.getOperation(req.operationId);
      if (existing) return this.replay(repo, existing, hash);
      if (repo.countActive() >= MAX_ACTIVE_WORKSPACES) return fail(409, "WORKSPACE_LIMIT");

      const now = this.now();
      const workspaceId = randomUUID();
      const windowId = randomUUID();
      const paneId = randomUUID();
      const sessionName = sessionNameFor(workspaceId);
      // Intent first: if the process dies after new-session, boot recovery
      // finds this row and settles it by the exact session name.
      repo.transaction(() => {
        repo.insertWorkspace({
          workspace: { id: workspaceId, name: req.name, projectPath, tmuxSessionName: sessionName },
          window: { id: windowId, name: "main", position: 0 },
          pane: { id: paneId, role: "placeholder", label: "Placeholder" },
          now,
        });
        repo.insertOperation({
          operationId: req.operationId,
          principalId,
          workspaceId,
          kind: "create",
          requestHash: hash,
          state: "pending",
          createdAt: now,
        });
      });

      this.inFlight.add(req.operationId);
      try {
        const server = this.server(config);
        let provisioned: Awaited<ReturnType<ManagedServer["provision"]>>;
        try {
          provisioned = await server.provision({
            sessionName,
            cwd: projectPath,
            workspaceId,
            paneMarker: paneId,
          });
        } catch (err) {
          log.warn("workspaces.create_dispatch_failed", {
            workspaceId,
            code: err instanceof TmuxError ? err.code : "error",
          });
          return this.settleUncertainCreate(config, repo, req.operationId, workspaceId);
        }
        const token = await (this.deps.startToken ?? processStartToken)(provisioned.panePid).catch(
          () => null,
        );
        const rec = repo.getRecord(workspaceId) as WorkspaceRecord;
        this.bindProvisioned(rec, provisioned, token, this.now());
        repo.transaction(() => {
          for (const run of rec.runs.values()) repo.insertRun(run);
          repo.saveRecord(rec, false, this.now());
        });
        return this.completeCreate(config, repo, req.operationId, workspaceId);
      } finally {
        this.inFlight.delete(req.operationId);
      }
    });
  }

  private bindProvisioned(
    rec: WorkspaceRecord,
    p: {
      server: { generation: string; serverRef: string; instance: string | null };
      sessionId: string;
      windowId: string;
      paneId: string;
      panePid: number;
    },
    token: string | null,
    now: number,
  ): void {
    const gen = p.server.generation;
    rec.workspace.tmuxSessionId = p.sessionId;
    rec.workspace.serverGeneration = gen;
    rec.workspace.serverRef = p.server.serverRef;
    rec.workspace.serverInstance = p.server.instance;
    rec.windows[0].tmuxWindowId = p.windowId;
    rec.windows[0].serverGeneration = gen;
    const pane = rec.panes[0];
    pane.tmuxPaneId = p.paneId;
    pane.serverGeneration = gen;
    const runId = randomUUID();
    pane.currentRunId = runId;
    rec.runs.set(pane.id, {
      id: runId,
      paneId: pane.id,
      provider: null,
      conversationId: null,
      pid: p.panePid,
      processBirth: token,
      state: "starting",
      startedAt: now,
      endedAt: null,
      exitCode: null,
      profileRevision: null,
      endedReason: null,
    });
  }

  /** Reconcile the new workspace against tmux before calling the create a success. */
  private async completeCreate(
    config: WorkspacesConfig,
    repo: WorkspacesRepository,
    operationId: string,
    workspaceId: string,
  ): Promise<Result<CreateResponse>> {
    const obs = await this.observe(config);
    const now = this.now();
    const rec = repo.getRecord(workspaceId) as WorkspaceRecord;
    const { record } = reconcileWorkspace(rec, obs, now);
    repo.saveRecord(record, true, now);
    const saved = repo.getRecord(workspaceId) as WorkspaceRecord;
    const body: CreateResponse = { operationId, workspace: toSnapshot(saved) };
    repo.finishOperation(operationId, "succeeded", JSON.stringify({ workspaceId }), now);
    log.info("workspaces.created", { workspaceId, state: saved.workspace.state });
    return { ok: true, status: 201, body };
  }

  /**
   * new-session failed or timed out, or the streamer died around it: tmux may
   * or may not hold the session. Look for it by its exact, preallocated name
   * and its marker; bind it if present, record failure if the server provably
   * lacks it, and say `unknown` otherwise. Nothing is retried or killed.
   */
  private async settleUncertainCreate(
    config: WorkspacesConfig,
    repo: WorkspacesRepository,
    operationId: string,
    workspaceId: string,
  ): Promise<Result<CreateResponse>> {
    const rec = repo.getRecord(workspaceId);
    if (!rec) return fail(404, "WORKSPACE_NOT_FOUND");
    const server = this.server(config);
    const now = this.now();
    let live: Awaited<ReturnType<ManagedServer["identify"]>> = null;
    let sessionId: string | null = null;
    try {
      live = await server.identify();
      if (live) sessionId = await server.findSession(rec.workspace.tmuxSessionName);
    } catch {
      rec.workspace.state = "unavailable";
      rec.workspace.stale = true;
      repo.saveRecord(rec, true, now);
      repo.finishOperation(operationId, "unknown", null, now);
      return fail(503, "OUTCOME_UNKNOWN");
    }
    if (!live || !sessionId) {
      // Provably not created. Kept as a stopped definition, not deleted: the
      // user asked for it, and a stopped workspace has no processes to lose.
      rec.workspace.state = "stopped";
      rec.workspace.stale = false;
      repo.saveRecord(rec, true, now);
      repo.finishOperation(operationId, "failed", null, now);
      return fail(503, "TMUX_UNAVAILABLE");
    }
    const topo = await listTopology(server.exec, server.socketPath).catch(() => null);
    const pane = topo?.panes.find(
      (p) => p.sessionId === sessionId && p.paneMarker === rec.panes[0]?.id,
    );
    if (
      !topo ||
      !pane ||
      topo.sessions.find((s) => s.sessionId === sessionId)?.workspaceMarker !== workspaceId
    ) {
      // The name matched but our markers did not: not provably ours.
      rec.workspace.state = "degraded";
      rec.workspace.drift = [{ kind: "session_marker_mismatch" }];
      repo.saveRecord(rec, true, now);
      repo.finishOperation(operationId, "unknown", null, now);
      return fail(503, "OUTCOME_UNKNOWN");
    }
    const token = await (this.deps.startToken ?? processStartToken)(pane.panePid).catch(() => null);
    this.bindProvisioned(
      rec,
      {
        server: live,
        sessionId,
        windowId: pane.windowId,
        paneId: pane.paneId,
        panePid: pane.panePid,
      },
      token,
      now,
    );
    repo.transaction(() => {
      for (const run of rec.runs.values()) repo.insertRun(run);
      repo.saveRecord(rec, false, now);
    });
    return this.completeCreate(config, repo, operationId, workspaceId);
  }

  private replay(
    repo: WorkspacesRepository,
    op: NonNullable<ReturnType<WorkspacesRepository["getOperation"]>>,
    hash: string,
  ): Result<CreateResponse> {
    if (op.requestHash !== hash) return fail(409, "OPERATION_CONFLICT");
    if (op.state === "pending") return fail(409, "OPERATION_IN_PROGRESS");
    if (op.state === "unknown") return fail(503, "OUTCOME_UNKNOWN");
    if (op.state === "failed" || !op.workspaceId) return fail(503, "TMUX_UNAVAILABLE");
    const rec = repo.getRecord(op.workspaceId);
    if (!rec) return fail(404, "WORKSPACE_NOT_FOUND");
    return {
      ok: true,
      status: 200,
      body: { operationId: op.operationId, workspace: toSnapshot(rec) },
    };
  }

  // ── read ──────────────────────────────────────────────────────────────────

  async list(
    principal: Principal | undefined,
    opts: { limit: number; offset: number },
  ): Promise<Result<{ workspaces: WorkspaceSummary[]; nextOffset: number | null }>> {
    const auth = this.authorize(principal, "read");
    if (!auth.ok) return auth;
    if (!this.deps.config()) return fail(503, "NOT_CONFIGURED");
    await this.refresh();
    const repo = this.deps.repo() as WorkspacesRepository;
    const rows = repo.listWorkspaces({ limit: opts.limit + 1, offset: opts.offset });
    const page = rows.slice(0, opts.limit);
    return {
      ok: true,
      status: 200,
      body: {
        workspaces: page.map((w) => ({
          id: w.id,
          name: w.name,
          projectPath: w.projectPath,
          state: w.state,
          revision: w.revision,
          stale: w.stale,
          observedAt: w.observedAt == null ? null : new Date(w.observedAt).toISOString(),
          paneCount: repo.paneCount(w.id),
        })),
        nextOffset: rows.length > opts.limit ? opts.offset + opts.limit : null,
      },
    };
  }

  async get(principal: Principal | undefined, id: string): Promise<Result<WorkspaceSnapshot>> {
    const auth = this.authorize(principal, "read");
    if (!auth.ok) return auth;
    if (!this.deps.config()) return fail(503, "NOT_CONFIGURED");
    await this.refresh();
    const rec = (this.deps.repo() as WorkspacesRepository).getRecord(id);
    if (!rec) return fail(404, "WORKSPACE_NOT_FOUND");
    return { ok: true, status: 200, body: toSnapshot(rec) };
  }

  // ── phase 2: process lifecycle ────────────────────────────────────────────
  //
  // Every mutation below follows one shape (spec §7.4):
  //   1. a replayed operation id returns its stored receipt, touching nothing;
  //   2. reconcile, then check every precondition against what tmux shows now
  //      (a refusal here records no receipt and mutates nothing);
  //   3. write intent (the pending receipt, and any new rows) before tmux;
  //   4. dispatch one tmux command at exact, verified ids;
  //   5. reconcile again and record the receipt's outcome.
  // A failure after dispatch is settled from markers and pids, never replayed.

  /** Auth, host, config and tmux checks shared by every mutation. */
  private async gate(
    principal: Principal | undefined,
  ): Promise<
    | { ok: true; principalId: string; config: WorkspacesConfig; repo: WorkspacesRepository }
    | Extract<Result<never>, { ok: false }>
  > {
    const auth = this.authorize(principal, "control");
    if (!auth.ok) return auth;
    const host = this.host();
    if (!host.supported) return fail(409, "UNSUPPORTED_HOST", host.reason) as never;
    const config = this.deps.config();
    if (!config) return fail(503, "NOT_CONFIGURED") as never;
    if (!(await this.versionSupported(config.tmuxPath))) {
      return fail(503, "TMUX_VERSION_UNSUPPORTED") as never;
    }
    const repo = this.deps.repo();
    if (!repo) return fail(503, "GRANTS_UNAVAILABLE") as never;
    return { ok: true, principalId: principal?.deviceId as string, config, repo };
  }

  private opHash(kind: string, principalId: string, workspaceId: string, body: unknown): string {
    return createHash("sha256")
      .update(JSON.stringify([kind, principalId, workspaceId, body]))
      .digest("hex");
  }

  /** The stored outcome of an operation id already seen, or null for a new one. */
  private receipt<T>(
    repo: WorkspacesRepository,
    operationId: string,
    hash: string,
  ): Result<T> | null {
    const op = repo.getOperation(operationId);
    if (!op) return null;
    if (op.requestHash !== hash) return fail(409, "OPERATION_CONFLICT");
    if (op.state === "pending") return fail(409, "OPERATION_IN_PROGRESS");
    if (op.state === "unknown") return fail(503, "OUTCOME_UNKNOWN");
    return storedResult<T>(op);
  }

  private record<T>(
    repo: WorkspacesRepository,
    operationId: string,
    r: Result<T>,
    state?: "succeeded" | "failed" | "unknown",
  ): Result<T> {
    const settled = state ?? (r.ok ? "succeeded" : "failed");
    const result = r.ok
      ? { status: r.status, body: r.body }
      : { status: r.status, code: r.code, ...(r.reason && { reason: r.reason }) };
    repo.finishOperation(operationId, settled, JSON.stringify(result), this.now());
    return r;
  }

  /** Reconcile one workspace now (inside the serial chain) and return it. */
  private async observeWorkspace(
    config: WorkspacesConfig,
    repo: WorkspacesRepository,
    workspaceId: string,
  ): Promise<WorkspaceRecord | null> {
    // No pending-operation recovery here: this runs inside an operation whose
    // own receipt is still pending. Every operation is one step of the serial
    // chain, so a pending receipt seen outside one is left by a dead process,
    // and refresh() (boot, list, get) settles those.
    const rec = repo.getRecord(workspaceId);
    if (!rec) return null;
    const obs = await this.observe(config);
    const now = this.now();
    const { record, changed: topo } = reconcileWorkspace(rec, obs, now);
    const bound = await this.bindConversations(record);
    repo.saveRecord(record, topo || bound, now);
    return repo.getRecord(workspaceId);
  }

  private usable(rec: WorkspaceRecord): Result<null> {
    const w = rec.workspace;
    if (w.stale || w.state === "unavailable") return fail(503, "TMUX_UNAVAILABLE");
    if ((w.state !== "active" && w.state !== "degraded") || !w.tmuxSessionId) {
      return fail(409, "WORKSPACE_NOT_ACTIVE", w.state);
    }
    return { ok: true, status: 200, body: null };
  }

  private stale<T>(rec: WorkspaceRecord): Result<T> {
    return { ok: false, status: 409, code: "WORKSPACE_STALE", revision: rec.workspace.revision };
  }

  /**
   * argv and cwd for a launch, after every approval and collision check.
   * Called again for a restart, from the pane's stored launch, so a restart is
   * held to exactly the checks a first launch is.
   */
  private async plan(
    repo: WorkspacesRepository,
    rec: WorkspaceRecord,
    launch: PaneLaunch,
    resumeConversationId: string | null,
  ): Promise<
    | {
        ok: true;
        argv: string[];
        cwd: string;
        role: PaneRole;
        provider: string | null;
        conversationId: string | null;
        profileRevision: number | null;
      }
    | Extract<Result<never>, { ok: false }>
  > {
    const projectPath = rec.workspace.projectPath;
    let argv: string[];
    let cwd = projectPath;
    let role: PaneRole;
    if (launch.kind === "approved-profile") {
      const approved = approvedForLaunch(repo.getProfile(launch.profileId), launch.revision);
      if (!approved.ok) return fail(409, "PROFILE_NOT_APPROVED", approved.reason) as never;
      const profile = repo.getProfile(launch.profileId) as NonNullable<
        ReturnType<WorkspacesRepository["getProfile"]>
      >;
      const dir = resolveProfileCwd(projectPath, profile.cwdSubdir);
      if (!dir) return fail(409, "PROFILE_NOT_APPROVED", "CWD_UNAVAILABLE") as never;
      argv = approved.argv;
      cwd = dir;
      role = profile.role;
    } else {
      role = "agent";
      const exe = (this.deps.locateAgent ?? locateProviderExe)(launch.provider);
      if (!exe?.startsWith("/")) return fail(503, "AGENT_NOT_FOUND") as never;
      const session = {
        provider: launch.provider,
        projectPath,
        ...(launch.model && { model: launch.model }),
        ...(launch.effort && { effort: launch.effort as never }),
      };
      if (resumeConversationId) {
        // Our own panes first: a run that may be alive already writes it.
        if (repo.conversationInUse(resumeConversationId)) {
          return fail(409, "CONVERSATION_BUSY", "WORKSPACE_RUN") as never;
        }
        const guard = this.deps.conversationGuard;
        if (!guard) return fail(503, "RESUME_UNAVAILABLE") as never;
        const verdict = await guard({
          provider: launch.provider,
          conversationId: resumeConversationId,
          projectPath,
        });
        if (!verdict.ok) {
          return fail(
            verdict.code === "CONVERSATION_BUSY" ? 409 : 400,
            verdict.code,
            verdict.reason,
          ) as never;
        }
        argv = [exe, ...handoffArgv(session, resumeConversationId, this.deps.claudeFlags?.())];
      } else {
        const sessionId = launch.provider === CLAUDE_CODE_PROVIDER ? randomUUID() : undefined;
        argv = [exe, ...freshTerminalArgv(session, sessionId, this.deps.claudeFlags?.())];
      }
    }
    try {
      directArgv(argv);
    } catch {
      return fail(409, "LAUNCH_ARGV_UNSAFE") as never;
    }
    return {
      ok: true,
      argv,
      cwd,
      role,
      provider: launch.kind === "agent" ? launch.provider : null,
      conversationId: resumeConversationId,
      profileRevision: launch.kind === "approved-profile" ? launch.revision : null,
    };
  }

  /** Turns a request's launch into the launch a pane stores, or a refusal. */
  private paneLaunchFrom(spec: LaunchSpec): PaneLaunch | Extract<Result<never>, { ok: false }> {
    if (spec.kind === "approved-profile") {
      return { kind: "approved-profile", profileId: spec.profileId, revision: spec.revision };
    }
    if (spec.provider !== CLAUDE_CODE_PROVIDER && spec.provider !== CODEX_CLI_PROVIDER) {
      return fail(400, "PROVIDER_UNSUPPORTED") as never;
    }
    if (spec.provider === CODEX_CLI_PROVIDER && (spec.model || spec.effort)) {
      // The terminal Codex argv carries neither (see handoffArgv); refuse rather than drop them.
      return fail(400, "INVALID_REQUEST", "CODEX_MODEL_EFFORT") as never;
    }
    if ((spec.model && !MODEL.test(spec.model)) || (spec.effort && !EFFORT.test(spec.effort))) {
      return fail(400, "INVALID_REQUEST") as never;
    }
    const defaults =
      spec.provider === CLAUDE_CODE_PROVIDER ? (this.deps.agentDefaults?.() ?? {}) : {};
    const model = spec.model ?? defaults.model;
    const effort = spec.effort ?? defaults.effort;
    return {
      kind: "agent",
      provider: spec.provider,
      ...(model && { model }),
      ...(effort && { effort }),
    };
  }

  private async bindRun(
    rec: WorkspaceRecord,
    pane: PaneRow,
    pid: number,
    meta: {
      provider: string | null;
      conversationId: string | null;
      profileRevision: number | null;
    },
  ): Promise<RunRow> {
    const token = await (this.deps.startToken ?? processStartToken)(pid).catch(() => null);
    const run: RunRow = {
      id: randomUUID(),
      paneId: pane.id,
      provider: meta.provider,
      conversationId: meta.conversationId,
      pid,
      processBirth: token,
      state: "starting",
      startedAt: this.now(),
      endedAt: null,
      exitCode: null,
      profileRevision: meta.profileRevision,
      endedReason: null,
    };
    pane.currentRunId = run.id;
    rec.runs.set(pane.id, run);
    return run;
  }

  /** `POST /api/workspaces/:id/panes`: a new window running an approved profile or an agent. */
  async launch(
    principal: Principal | undefined,
    workspaceId: string,
    req: LaunchRequest,
  ): Promise<Result<PaneMutationResponse>> {
    const g = await this.gate(principal);
    if (!g.ok) return g;
    const { principalId, config, repo } = g;
    return this.serial(async () => {
      const hash = this.opHash("launch", principalId, workspaceId, req);
      const replay = this.receipt<PaneMutationResponse>(repo, req.operationId, hash);
      if (replay) return replay;

      const rec = await this.observeWorkspace(config, repo, workspaceId);
      if (!rec) return fail(404, "WORKSPACE_NOT_FOUND");
      const ready = this.usable(rec);
      if (!ready.ok) return ready;
      if (rec.workspace.revision !== req.expectedRevision) return this.stale(rec);
      if (rec.panes.length >= MAX_PANES_PER_WORKSPACE) return fail(409, "PANE_LIMIT");
      const launch = this.paneLaunchFrom(req.launch);
      if ("ok" in launch) return launch;
      const resumeId =
        req.launch.kind === "agent" ? (req.launch.resumeConversationId ?? null) : null;
      const plan = await this.plan(repo, rec, launch, resumeId);
      if (!plan.ok) return plan;
      if (req.role && req.role !== plan.role) return fail(400, "INVALID_REQUEST", "ROLE_MISMATCH");

      const windowId = randomUUID();
      const paneId = randomUUID();
      repo.transaction(() => {
        repo.insertPane({
          workspaceId,
          window: {
            id: windowId,
            name: req.placement?.name ?? req.label,
            position: repo.nextWindowPosition(workspaceId),
          },
          windowId,
          pane: { id: paneId, role: plan.role, label: req.label, launch },
        });
        repo.insertOperation({
          operationId: req.operationId,
          principalId,
          workspaceId,
          kind: "launch",
          requestHash: hash,
          state: "pending",
          createdAt: this.now(),
          target: paneId,
        });
      });

      const server = this.server(config);
      let launched: Awaited<ReturnType<ManagedServer["newWindow"]>>;
      try {
        launched = await server.newWindow({
          sessionId: rec.workspace.tmuxSessionId as string,
          windowName: windowNameFor(windowId),
          cwd: plan.cwd,
          argv: plan.argv,
          paneMarker: paneId,
        });
      } catch (err) {
        log.warn("workspaces.launch_dispatch_failed", {
          workspaceId,
          paneId,
          code: err instanceof TmuxError ? err.code : "error",
        });
        const op = repo.getOperation(req.operationId) as OperationRow;
        await this.settleUncertainMutation(config, repo, op);
        return storedResult<PaneMutationResponse>(
          repo.getOperation(req.operationId) as OperationRow,
        );
      }
      const fresh = repo.getRecord(workspaceId) as WorkspaceRecord;
      const pane = fresh.panes.find((p) => p.id === paneId) as PaneRow;
      const win = fresh.windows.find((w) => w.id === windowId);
      const gen = fresh.workspace.serverGeneration;
      pane.tmuxPaneId = launched.paneId;
      pane.serverGeneration = gen;
      if (win) {
        win.tmuxWindowId = launched.windowId;
        win.serverGeneration = gen;
      }
      const run = await this.bindRun(fresh, pane, launched.panePid, plan);
      repo.transaction(() => {
        repo.insertRun(run);
        repo.saveRecord(fresh, true, this.now());
      });
      const after = (await this.observeWorkspace(config, repo, workspaceId)) as WorkspaceRecord;
      log.info("workspaces.launched", {
        workspaceId,
        paneId,
        runId: run.id,
        kind: launch.kind,
        ...(launch.kind === "agent" && { provider: launch.provider }),
      });
      return this.record(repo, req.operationId, {
        ok: true,
        status: 201,
        body: { operationId: req.operationId, paneId, runId: run.id, workspace: toSnapshot(after) },
      });
    });
  }

  private findPane(rec: WorkspaceRecord, paneId: string): PaneRow | null {
    return rec.panes.find((p) => p.id === paneId) ?? null;
  }

  /** `POST /api/workspaces/:id/panes/:paneId/restart`: a dead pane, relaunched as it was launched. */
  async restart(
    principal: Principal | undefined,
    workspaceId: string,
    paneId: string,
    req: RestartRequest,
  ): Promise<Result<PaneMutationResponse>> {
    const g = await this.gate(principal);
    if (!g.ok) return g;
    const { principalId, config, repo } = g;
    return this.serial(async () => {
      const hash = this.opHash("restart", principalId, workspaceId, { paneId, ...req });
      const replay = this.receipt<PaneMutationResponse>(repo, req.operationId, hash);
      if (replay) return replay;

      const rec = await this.observeWorkspace(config, repo, workspaceId);
      if (!rec) return fail(404, "WORKSPACE_NOT_FOUND");
      const ready = this.usable(rec);
      if (!ready.ok) return ready;
      const pane = this.findPane(rec, paneId);
      if (!pane) return fail(404, "PANE_NOT_FOUND");
      if (rec.workspace.revision !== req.expectedRevision) return this.stale(rec);
      if (!paneVerified(rec, pane)) return fail(409, "PANE_NOT_OWNED");
      const prev = rec.runs.get(pane.id);
      // Only a pane tmux reported dead. A running (or unaccounted-for) agent is
      // never restarted: that is how two writers end up on one conversation.
      if (!prev || (prev.state !== "exited" && prev.state !== "failed")) {
        return fail(409, "PROCESS_STILL_RUNNING");
      }
      if (!pane.launch) return fail(409, "NOT_RESTARTABLE");
      const resumeId = pane.launch.kind === "agent" ? prev.conversationId : null;
      const plan = await this.plan(repo, rec, pane.launch, resumeId);
      if (!plan.ok) return plan;

      repo.insertOperation({
        operationId: req.operationId,
        principalId,
        workspaceId,
        kind: "restart",
        requestHash: hash,
        state: "pending",
        createdAt: this.now(),
        target: paneId,
      });
      let pid: number;
      try {
        pid = await this.server(config).respawnDeadPane({
          paneId: pane.tmuxPaneId as string,
          cwd: plan.cwd,
          argv: plan.argv,
        });
      } catch (err) {
        log.warn("workspaces.restart_dispatch_failed", {
          workspaceId,
          paneId,
          code: err instanceof TmuxError ? err.code : "error",
        });
        await this.settleUncertainMutation(
          config,
          repo,
          repo.getOperation(req.operationId) as OperationRow,
        );
        return storedResult<PaneMutationResponse>(
          repo.getOperation(req.operationId) as OperationRow,
        );
      }
      const fresh = repo.getRecord(workspaceId) as WorkspaceRecord;
      const target = this.findPane(fresh, paneId) as PaneRow;
      const run = await this.bindRun(fresh, target, pid, plan);
      repo.transaction(() => {
        repo.insertRun(run);
        repo.saveRecord(fresh, true, this.now());
      });
      const after = (await this.observeWorkspace(config, repo, workspaceId)) as WorkspaceRecord;
      log.info("workspaces.restarted", {
        workspaceId,
        paneId,
        runId: run.id,
        previousRunId: prev.id,
      });
      return this.record(repo, req.operationId, {
        ok: true,
        status: 200,
        body: { operationId: req.operationId, paneId, runId: run.id, workspace: toSnapshot(after) },
      });
    });
  }

  private async impactOf(rec: WorkspaceRecord, panes: PaneRow[]): Promise<ImpactPane[]> {
    const count = this.deps.processCount ?? defaultProcessCount;
    return Promise.all(
      panes.map(async (p) => {
        const run = rec.runs.get(p.id);
        const alive = run && run.pid != null && run.state !== "exited" && run.state !== "failed";
        return {
          paneId: p.id,
          role: p.role,
          label: p.label,
          processState: run?.state ?? "unbound",
          processCount: alive ? await count(run.pid as number).catch(() => -1) : 0,
          ...(run?.provider &&
            run.conversationId && {
              conversation: { provider: run.provider, id: run.conversationId },
            }),
        };
      }),
    );
  }

  /**
   * The panes a close or stop would end, after checking every one is ours.
   * Shared by the preview and the confirmed call, so the two compute the
   * impact identically and a changed topology changes the hash.
   */
  private async impact(
    rec: WorkspaceRecord,
    kind: ConfirmationKind,
    paneId: string | null,
  ): Promise<
    | { ok: true; panes: ImpactPane[]; endsWorkspace: boolean; target: string; hash: string }
    | Extract<Result<never>, { ok: false }>
  > {
    const ready = this.usable(rec);
    if (!ready.ok) return ready as never;
    let targets: PaneRow[];
    let endsWorkspace: boolean;
    if (kind === "close") {
      const pane = this.findPane(rec, paneId as string);
      if (!pane) return fail(404, "PANE_NOT_FOUND") as never;
      if (!paneVerified(rec, pane)) return fail(409, "PANE_NOT_OWNED") as never;
      targets = [pane];
      endsWorkspace = rec.panes.filter((p) => p.tmuxPaneId).length === 1;
    } else {
      // Stop ends the whole tmux session, so every pane in it must be one we
      // can vouch for: no unmanaged pane, no linked window, no unverified process.
      if (rec.workspace.drift.length > 0) {
        return fail(
          409,
          "WORKSPACE_NOT_VERIFIED",
          [...new Set(rec.workspace.drift.map((d) => d.kind))].join(","),
        ) as never;
      }
      targets = rec.panes.filter((p) => p.tmuxPaneId);
      if (targets.some((p) => !paneVerified(rec, p))) {
        return fail(409, "WORKSPACE_NOT_VERIFIED", "PANE_UNBOUND") as never;
      }
      endsWorkspace = true;
    }
    const panes = await this.impactOf(rec, targets);
    const target = kind === "close" ? (paneId as string) : rec.workspace.id;
    const hash = impactHash([
      kind,
      target,
      endsWorkspace,
      targets.map((p) => {
        const r = rec.runs.get(p.id);
        return [p.id, p.tmuxPaneId, r?.id, r?.pid, r?.processBirth, r?.state];
      }),
    ]);
    return { ok: true, panes, endsWorkspace, target, hash };
  }

  private async preview(
    principal: Principal | undefined,
    workspaceId: string,
    kind: ConfirmationKind,
    paneId: string | null,
  ): Promise<Result<ImpactPreview>> {
    const g = await this.gate(principal);
    if (!g.ok) return g;
    const { principalId, config, repo } = g;
    return this.serial(async () => {
      const rec = await this.observeWorkspace(config, repo, workspaceId);
      if (!rec) return fail(404, "WORKSPACE_NOT_FOUND");
      const imp = await this.impact(rec, kind, paneId);
      if (!imp.ok) return imp;
      const { token, expiresAt } = this.confirmations.issue({
        principalId,
        workspaceId,
        kind,
        target: imp.target,
        revision: rec.workspace.revision,
        impactHash: imp.hash,
      });
      return {
        ok: true,
        status: 200,
        body: {
          confirmationToken: token,
          expiresAt: new Date(expiresAt).toISOString(),
          revision: rec.workspace.revision,
          panes: imp.panes,
          endsWorkspace: imp.endsWorkspace,
        },
      };
    });
  }

  closePreview(principal: Principal | undefined, workspaceId: string, paneId: string) {
    return this.preview(principal, workspaceId, "close", paneId);
  }

  stopPreview(principal: Principal | undefined, workspaceId: string) {
    return this.preview(principal, workspaceId, "stop", null);
  }

  /** Marks what the streamer itself ended, so history says "closed", not an exit code it never saw. */
  private endRuns(rec: WorkspaceRecord, paneIds: string[], reason: "closed" | "stopped"): void {
    const now = this.now();
    for (const id of paneIds) {
      const run = rec.runs.get(id);
      if (!run || run.state === "exited" || run.state === "failed") continue;
      run.state = "exited";
      run.endedAt = now;
      run.endedReason = reason;
    }
  }

  private async confirmed(
    principal: Principal | undefined,
    workspaceId: string,
    kind: ConfirmationKind,
    paneId: string | null,
    req: ConfirmedRequest,
  ): Promise<Result<{ operationId: string; workspace: WorkspaceSnapshot }>> {
    const g = await this.gate(principal);
    if (!g.ok) return g;
    const { principalId, config, repo } = g;
    return this.serial(async () => {
      // The token is not part of the hash: a retry after a lost response
      // carries a spent token, and must still get the stored receipt.
      const hash = this.opHash(kind, principalId, workspaceId, {
        paneId,
        operationId: req.operationId,
      });
      const replay = this.receipt<{ operationId: string; workspace: WorkspaceSnapshot }>(
        repo,
        req.operationId,
        hash,
      );
      if (replay) return replay;

      const rec = await this.observeWorkspace(config, repo, workspaceId);
      if (!rec) return fail(404, "WORKSPACE_NOT_FOUND");
      const imp = await this.impact(rec, kind, paneId);
      if (!imp.ok) return imp;
      const spent = this.confirmations.consume(req.confirmationToken, {
        principalId,
        workspaceId,
        kind,
        target: imp.target,
        revision: rec.workspace.revision,
        impactHash: imp.hash,
      });
      if (!spent.ok) return fail(409, spent.code);

      repo.insertOperation({
        operationId: req.operationId,
        principalId,
        workspaceId,
        kind,
        requestHash: hash,
        state: "pending",
        createdAt: this.now(),
        target: paneId,
      });
      const server = this.server(config);
      try {
        if (kind === "close") {
          await server.killPane(this.findPane(rec, paneId as string)?.tmuxPaneId as string);
        } else {
          await server.killSession(rec.workspace.tmuxSessionId as string);
        }
      } catch (err) {
        log.warn("workspaces.kill_dispatch_failed", {
          workspaceId,
          kind,
          code: err instanceof TmuxError ? err.code : "error",
        });
        await this.settleUncertainMutation(
          config,
          repo,
          repo.getOperation(req.operationId) as OperationRow,
        );
        return storedResult(repo.getOperation(req.operationId) as OperationRow);
      }
      this.applyKill(repo, workspaceId, kind, paneId);
      const after = (await this.observeWorkspace(config, repo, workspaceId)) as WorkspaceRecord;
      log.info(kind === "close" ? "workspaces.pane_closed" : "workspaces.stopped", {
        workspaceId,
        ...(paneId && { paneId }),
        processes: imp.panes.reduce((n, p) => n + Math.max(0, p.processCount), 0),
      });
      return this.record(repo, req.operationId, {
        ok: true,
        status: 200,
        body: { operationId: req.operationId, workspace: toSnapshot(after) },
      });
    });
  }

  private applyKill(
    repo: WorkspacesRepository,
    workspaceId: string,
    kind: ConfirmationKind,
    paneId: string | null,
  ): void {
    const rec = repo.getRecord(workspaceId);
    if (!rec) return;
    const now = this.now();
    repo.transaction(() => {
      if (kind === "close") {
        this.endRuns(rec, [paneId as string], "closed");
        repo.saveRecord(rec, true, now);
        repo.closePane(paneId as string, now);
      } else {
        this.endRuns(
          rec,
          rec.panes.map((p) => p.id),
          "stopped",
        );
        repo.saveRecord(rec, true, now);
      }
    });
  }

  /** `POST /api/workspaces/:id/panes/:paneId/close`, with a token from close-preview. */
  close(
    principal: Principal | undefined,
    workspaceId: string,
    paneId: string,
    req: ConfirmedRequest,
  ) {
    return this.confirmed(principal, workspaceId, "close", paneId, req);
  }

  /** `POST /api/workspaces/:id/stop`, with a token from stop-preview. Never `kill-server`. */
  stop(principal: Principal | undefined, workspaceId: string, req: ConfirmedRequest) {
    return this.confirmed(principal, workspaceId, "stop", null, req);
  }

  /**
   * A launch, restart, close or stop the streamer cannot vouch for the outcome
   * of: the dispatch failed or timed out, or the process died around it.
   * Settle it from what tmux shows, by the exact pane marker and pid. Nothing
   * is re-run and nothing is killed to compensate.
   */
  private async settleUncertainMutation(
    config: WorkspacesConfig,
    repo: WorkspacesRepository,
    op: OperationRow,
  ): Promise<void> {
    const now = this.now();
    const done = (state: "succeeded" | "failed" | "unknown", r: Result<unknown>) =>
      this.record(repo, op.operationId, r, state);
    const rec = op.workspaceId ? repo.getRecord(op.workspaceId) : null;
    if (!rec) {
      done("failed", fail(404, "WORKSPACE_NOT_FOUND"));
      return;
    }
    const obs = await this.observe(config);
    if (obs.kind === "unreachable") {
      done("unknown", fail(503, "OUTCOME_UNKNOWN"));
      return;
    }
    const live = obs.kind === "live" && obs.server.generation === rec.workspace.serverGeneration;
    const panes = live ? obs.panes.filter((p) => p.sessionId === rec.workspace.tmuxSessionId) : [];
    const pane = op.target ? rec.panes.find((p) => p.id === op.target) : undefined;
    const seen = op.target ? panes.find((p) => p.paneMarker === op.target) : undefined;

    if (op.kind === "launch") {
      if (!seen || seen.dead || !pane) {
        // Provably never came up (or came up and died with nothing to bind):
        // the logical pane leaves the topology; nothing is retried.
        if (pane && !seen) repo.closePane(pane.id, now);
        done("failed", fail(503, "TMUX_UNAVAILABLE", "LAUNCH_NOT_OBSERVED"));
        return;
      }
      pane.tmuxPaneId = seen.paneId;
      pane.serverGeneration = rec.workspace.serverGeneration;
      const win = rec.windows.find((w) => w.id === pane.windowId);
      if (win) {
        win.tmuxWindowId = seen.windowId;
        win.serverGeneration = rec.workspace.serverGeneration;
      }
      const launch = pane.launch;
      const run = await this.bindRun(rec, pane, seen.panePid, {
        provider: launch?.kind === "agent" ? launch.provider : null,
        conversationId: null,
        profileRevision: launch?.kind === "approved-profile" ? launch.revision : null,
      });
      repo.transaction(() => {
        repo.insertRun(run);
        repo.saveRecord(rec, true, now);
      });
      done("succeeded", {
        ok: true,
        status: 200,
        body: { operationId: op.operationId, paneId: pane.id, runId: run.id, recovered: true },
      });
      return;
    }
    if (op.kind === "restart") {
      const prev = pane ? rec.runs.get(pane.id) : undefined;
      const atPane = pane?.tmuxPaneId ? panes.find((p) => p.paneId === pane.tmuxPaneId) : undefined;
      if (pane && atPane && !atPane.dead && atPane.panePid !== prev?.pid) {
        const launch = pane.launch;
        const run = await this.bindRun(rec, pane, atPane.panePid, {
          provider: launch?.kind === "agent" ? launch.provider : null,
          conversationId: launch?.kind === "agent" ? (prev?.conversationId ?? null) : null,
          profileRevision: launch?.kind === "approved-profile" ? launch.revision : null,
        });
        repo.transaction(() => {
          repo.insertRun(run);
          repo.saveRecord(rec, true, now);
        });
        done("succeeded", {
          ok: true,
          status: 200,
          body: { operationId: op.operationId, paneId: pane.id, runId: run.id, recovered: true },
        });
      } else {
        done("failed", fail(503, "TMUX_UNAVAILABLE", "RESTART_NOT_OBSERVED"));
      }
      return;
    }
    if (op.kind === "close" || op.kind === "stop") {
      const gone =
        op.kind === "close"
          ? !pane?.tmuxPaneId || !panes.some((p) => p.paneId === pane.tmuxPaneId)
          : !panes.length;
      if (gone) {
        this.applyKill(repo, rec.workspace.id, op.kind, op.target);
        done("succeeded", {
          ok: true,
          status: 200,
          body: { operationId: op.operationId, recovered: true },
        });
      } else {
        done("failed", fail(503, "TMUX_UNAVAILABLE", "KILL_NOT_OBSERVED"));
      }
      return;
    }
    done("unknown", fail(503, "OUTCOME_UNKNOWN"));
  }

  // ── phase 2: reads ────────────────────────────────────────────────────────

  /** `GET /api/workspaces/:id/panes/:paneId/screen`: bounded, sanitised, never persisted. */
  async screen(
    principal: Principal | undefined,
    workspaceId: string,
    paneId: string,
  ): Promise<Result<ScreenResponse>> {
    const auth = this.authorize(principal, "read");
    if (!auth.ok) return auth;
    const config = this.deps.config();
    if (!config) return fail(503, "NOT_CONFIGURED");
    await this.refresh();
    const repo = this.deps.repo() as WorkspacesRepository;
    const rec = repo.getRecord(workspaceId);
    if (!rec) return fail(404, "WORKSPACE_NOT_FOUND");
    const pane = this.findPane(rec, paneId);
    if (!pane) return fail(404, "PANE_NOT_FOUND");
    if (!paneVerified(rec, pane)) return fail(409, "PANE_NOT_OWNED");
    const server = this.server(config);
    let screen: PaneScreen;
    try {
      screen = await (this.deps.capture ?? ((s, id) => capturePane(s.exec, s.socketPath, id)))(
        server,
        pane.tmuxPaneId as `%${number}`,
      );
    } catch {
      return fail(503, "TMUX_UNAVAILABLE");
    }
    const run = rec.runs.get(pane.id);
    return {
      ok: true,
      status: 200,
      body: {
        ...screen,
        paneId: pane.id,
        ...(run && { runId: run.id }),
        processState: run?.state ?? "unbound",
      },
    };
  }

  /** `GET /api/workspace-profiles`: what may be launched, without paths or argv. */
  profiles(
    principal: Principal | undefined,
  ): Result<{ profiles: ReturnType<typeof profileSummary>[] }> {
    const auth = this.authorize(principal, "read");
    if (!auth.ok) return auth;
    const repo = this.deps.repo() as WorkspacesRepository;
    return { ok: true, status: 200, body: { profiles: repo.listProfiles().map(profileSummary) } };
  }

  /** `GET /api/workspace-operations/:id`: a receipt, for the device that submitted it only. */
  operation(
    principal: Principal | undefined,
    operationId: string,
  ): Result<{
    operationId: string;
    kind: string;
    state: string;
    workspaceId: string | null;
    result?: unknown;
  }> {
    const auth = this.authorize(principal, "read");
    if (!auth.ok) return auth;
    const op = (this.deps.repo() as WorkspacesRepository).getOperation(operationId);
    // Another device's operation reads as absent, not forbidden: ids are not a directory.
    if (!op || op.principalId !== principal?.deviceId) return fail(404, "OPERATION_NOT_FOUND");
    let result: unknown;
    try {
      result = op.result ? JSON.parse(op.result) : undefined;
    } catch {}
    return {
      ok: true,
      status: 200,
      body: {
        operationId: op.operationId,
        kind: op.kind,
        state: op.state,
        workspaceId: op.workspaceId,
        ...(result !== undefined && { result }),
      },
    };
  }
}

/** A finished receipt as the Result it recorded. */
function storedResult<T>(op: OperationRow): Result<T> {
  if (op.state === "pending") return fail(409, "OPERATION_IN_PROGRESS");
  if (op.state === "unknown") return fail(503, "OUTCOME_UNKNOWN");
  let parsed: { status?: number; body?: T; code?: WorkspaceErrorCode; reason?: string } = {};
  try {
    parsed = op.result ? JSON.parse(op.result) : {};
  } catch {}
  if (op.state === "succeeded" && parsed.body !== undefined) {
    // A replay answers 200 whatever the first answer was: nothing new was made.
    return { ok: true, status: 200, body: parsed.body };
  }
  return fail(parsed.status ?? 503, parsed.code ?? "TMUX_UNAVAILABLE", parsed.reason);
}
