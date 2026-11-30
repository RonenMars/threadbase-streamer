import { createHash, randomUUID } from "crypto";
import { stat } from "fs/promises";
import { resolveBrowsePath } from "../browse";
import { getLogger } from "../logger";
import type { Principal } from "../services/security/capabilities";
import { parseTmuxVersion, readTmuxVersion, TmuxError, tmuxVersionSupported } from "../tmux/client";
import { listTopology } from "../tmux/pane-inventory";
import { processStartToken } from "../tmux/process-table";
import { canonicalizeProjectPath } from "../utils/canonicalizeProjectPath";
import type { WorkspacesConfig } from "./config";
import { type HostSupport, hostSupport } from "./host";
import { ManagedServer } from "./managed-server";
import { type Observation, reconcileWorkspace } from "./reconciler";
import type { WorkspaceScope, WorkspacesRepository } from "./repository";
import type { WorkspaceRecord, WorkspaceSnapshot, WorkspaceSummary } from "./types";

const log = getLogger("workspaces");

/** Pilot limits from spec §11; code, not config, until they are benchmarked. */
export const MAX_ACTIVE_WORKSPACES = 10;
export const MAX_WORKSPACE_NAME = 80;
/** List and get reuse an inventory younger than this instead of asking tmux again. */
export const REFRESH_MIN_INTERVAL_MS = 2_000;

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
  | "WORKSPACE_NOT_FOUND";

export type Result<T> =
  | { ok: true; status: number; body: T }
  | { ok: false; status: number; code: WorkspaceErrorCode; reason?: string };

function fail<T>(status: number, code: WorkspaceErrorCode, reason?: string): Result<T> {
  return { ok: false, status, code, ...(reason && { reason }) };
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
}

export function sessionNameFor(workspaceId: string): string {
  return `tbw-${workspaceId.replace(/-/g, "").slice(0, 12)}`;
}

function requestHash(req: CreateRequest, principalId: string): string {
  return createHash("sha256")
    .update(JSON.stringify(["create", principalId, req.name, req.projectPath]))
    .digest("hex");
}

export function toSnapshot(rec: WorkspaceRecord): WorkspaceSnapshot {
  const w = rec.workspace;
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
    // Phase 1 has no mutation beyond create: every action is off until it exists.
    capabilities: {
      launch: false,
      stop: false,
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
            processState: run?.state ?? "unbound",
            ...(run?.exitCode != null && { exitCode: run.exitCode }),
            ...(run?.provider &&
              run.conversationId && {
                conversation: { provider: run.provider, id: run.conversationId },
              }),
            capabilities: { screen: false, restart: false, close: false, input: false },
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

  constructor(private readonly deps: WorkspaceServiceDeps) {}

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
      const { record, changed } = reconcileWorkspace(rec, obs, now);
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
      if (op.kind !== "create" || !op.workspaceId) continue;
      await this.settleUncertainCreate(config, repo, op.operationId, op.workspaceId);
    }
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
}
