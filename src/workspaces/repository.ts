import type Database from "better-sqlite3";
import { randomBytes } from "crypto";
import {
  type Drift,
  PANE_ROLES,
  type PaneLaunch,
  type PaneRole,
  type PaneRow,
  RUN_STATES,
  type RunRow,
  type RunState,
  type WindowRow,
  WORKSPACE_STATES,
  type WorkspaceRecord,
  type WorkspaceRow,
  type WorkspaceState,
} from "./types";

export const WORKSPACE_SCOPES = ["read", "control"] as const;
export type WorkspaceScope = (typeof WORKSPACE_SCOPES)[number];

export interface WorkspaceGrant {
  grantId: string;
  deviceId: string;
  scopes: WorkspaceScope[];
  createdAt: number;
  revokedAt: number | null;
}

export type OperationState = "pending" | "succeeded" | "failed" | "unknown";

export interface OperationRow {
  operationId: string;
  principalId: string;
  workspaceId: string | null;
  kind: string;
  requestHash: string;
  state: OperationState;
  result: string | null;
  createdAt: number;
  updatedAt: number;
  /** Logical pane the operation acts on (launch, restart, close). */
  target: string | null;
}

export interface LaunchProfile {
  id: string;
  revision: number;
  label: string;
  role: PaneRole;
  executable: string;
  executableReal: string;
  args: string[];
  cwdSubdir: string;
  createdAt: number;
  updatedAt: number;
  revokedAt: number | null;
}

interface ProfileDb {
  id: string;
  revision: number;
  label: string;
  role: string;
  executable: string;
  executable_real: string;
  args: string;
  cwd_subdir: string;
  created_at: number;
  updated_at: number;
  revoked_at: number | null;
}

function parseArgs(raw: string): string[] | null {
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) && v.every((a) => typeof a === "string") ? v : null;
  } catch {
    return null;
  }
}

function toProfile(r: ProfileDb): LaunchProfile | null {
  const args = parseArgs(r.args);
  // A row this build cannot read is not approved: refuse rather than guess.
  if (!args || !(PANE_ROLES as readonly string[]).includes(r.role)) return null;
  return {
    id: r.id,
    revision: r.revision,
    label: r.label,
    role: r.role as PaneRole,
    executable: r.executable,
    executableReal: r.executable_real,
    args,
    cwdSubdir: r.cwd_subdir,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    revokedAt: r.revoked_at,
  };
}

function parseLaunch(raw: string | null): PaneLaunch | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<PaneLaunch> | null;
    if (v?.kind === "approved-profile" && typeof v.profileId === "string") {
      return { kind: v.kind, profileId: v.profileId, revision: Number(v.revision) };
    }
    if (v?.kind === "agent" && (v.provider === "claude-code" || v.provider === "codex-cli")) {
      return {
        kind: "agent",
        provider: v.provider,
        ...(typeof v.model === "string" && { model: v.model }),
        ...(typeof v.effort === "string" && { effort: v.effort }),
      };
    }
  } catch {}
  return null;
}

interface WsDb {
  id: string;
  name: string;
  project_path: string;
  state: string;
  revision: number;
  stale: number;
  tmux_session_name: string;
  tmux_session_id: string | null;
  server_ref: string | null;
  server_generation: string | null;
  server_instance: string | null;
  drift: string;
  observed_at: number | null;
  created_at: number;
  updated_at: number;
  archived_at: number | null;
}

function oneOf<T extends string>(values: readonly T[], raw: string, fallback: T): T {
  return (values as readonly string[]).includes(raw) ? (raw as T) : fallback;
}

function parseDrift(raw: string): Drift[] {
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? (v as Drift[]) : [];
  } catch {
    return [];
  }
}

function toWorkspace(r: WsDb): WorkspaceRow {
  return {
    id: r.id,
    name: r.name,
    projectPath: r.project_path,
    ownership: "managed",
    // An unknown stored state (a newer build wrote it) degrades rather than throws.
    state: oneOf<WorkspaceState>(WORKSPACE_STATES, r.state, "degraded"),
    revision: r.revision,
    stale: r.stale === 1,
    tmuxSessionName: r.tmux_session_name,
    tmuxSessionId: r.tmux_session_id,
    serverRef: r.server_ref,
    serverGeneration: r.server_generation,
    serverInstance: r.server_instance,
    drift: parseDrift(r.drift),
    observedAt: r.observed_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    archivedAt: r.archived_at,
  };
}

function parseScopes(raw: string): WorkspaceScope[] {
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v)
      ? v.filter((s): s is WorkspaceScope => (WORKSPACE_SCOPES as readonly unknown[]).includes(s))
      : [];
  } catch {
    return [];
  }
}

export function newGrantId(): string {
  return `wg_${randomBytes(9).toString("base64url")}`;
}

/**
 * runtime.db persistence for workspaces. Pure storage: it never talks to tmux,
 * and a write here is never taken as evidence of what tmux holds.
 */
export class WorkspacesRepository {
  constructor(private readonly db: Database.Database) {}

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  insertWorkspace(input: {
    workspace: Pick<WorkspaceRow, "id" | "name" | "projectPath" | "tmuxSessionName">;
    window: Pick<WindowRow, "id" | "name" | "position">;
    pane: Pick<PaneRow, "id" | "role" | "label">;
    now: number;
  }): void {
    const { workspace: w, window: win, pane, now } = input;
    this.db
      .prepare(
        `INSERT INTO workspaces (id, name, project_path, state, revision, tmux_session_name, created_at, updated_at)
         VALUES (?, ?, ?, 'provisioning', 0, ?, ?, ?)`,
      )
      .run(w.id, w.name, w.projectPath, w.tmuxSessionName, now, now);
    this.db
      .prepare(
        "INSERT INTO workspace_windows (id, workspace_id, name, position) VALUES (?, ?, ?, ?)",
      )
      .run(win.id, w.id, win.name, win.position);
    this.db
      .prepare("INSERT INTO workspace_panes (id, window_id, role, label) VALUES (?, ?, ?, ?)")
      .run(pane.id, win.id, pane.role, pane.label);
  }

  getWorkspace(id: string): WorkspaceRow | null {
    const r = this.db.prepare("SELECT * FROM workspaces WHERE id = ?").get(id) as WsDb | undefined;
    return r ? toWorkspace(r) : null;
  }

  listWorkspaces(opts: { limit: number; offset: number }): WorkspaceRow[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM workspaces WHERE archived_at IS NULL
            ORDER BY created_at, id LIMIT ? OFFSET ?`,
        )
        .all(opts.limit, opts.offset) as WsDb[]
    ).map(toWorkspace);
  }

  /** Every workspace reconciliation should look at: not archived. */
  liveWorkspaceIds(): string[] {
    return (
      this.db
        .prepare("SELECT id FROM workspaces WHERE archived_at IS NULL ORDER BY created_at, id")
        .all() as Array<{ id: string }>
    ).map((r) => r.id);
  }

  /** Counted against the pilot limit: anything that may hold processes. */
  countActive(): number {
    const r = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM workspaces
          WHERE archived_at IS NULL AND state NOT IN ('stopped', 'archived')`,
      )
      .get() as { n: number };
    return r.n;
  }

  paneCount(workspaceId: string): number {
    const r = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM workspace_panes p
           JOIN workspace_windows w ON w.id = p.window_id WHERE w.workspace_id = ?`,
      )
      .get(workspaceId) as { n: number };
    return r.n;
  }

  getRecord(id: string): WorkspaceRecord | null {
    const workspace = this.getWorkspace(id);
    if (!workspace) return null;
    const windows = (
      this.db
        .prepare("SELECT * FROM workspace_windows WHERE workspace_id = ? ORDER BY position, id")
        .all(id) as Array<{
        id: string;
        workspace_id: string;
        name: string;
        position: number;
        tmux_window_id: string | null;
        server_generation: string | null;
      }>
    ).map(
      (r): WindowRow => ({
        id: r.id,
        workspaceId: r.workspace_id,
        name: r.name,
        position: r.position,
        tmuxWindowId: r.tmux_window_id,
        serverGeneration: r.server_generation,
      }),
    );
    const panes = (
      this.db
        .prepare(
          `SELECT p.* FROM workspace_panes p JOIN workspace_windows w ON w.id = p.window_id
            WHERE w.workspace_id = ? AND p.closed_at IS NULL ORDER BY w.position, p.id`,
        )
        .all(id) as Array<{
        id: string;
        window_id: string;
        role: string;
        label: string;
        tmux_pane_id: string | null;
        server_generation: string | null;
        current_run_id: string | null;
        revision: number;
        launch: string | null;
      }>
    ).map(
      (r): PaneRow => ({
        id: r.id,
        windowId: r.window_id,
        role: oneOf<PaneRole>(PANE_ROLES, r.role, "terminal"),
        label: r.label,
        tmuxPaneId: r.tmux_pane_id,
        serverGeneration: r.server_generation,
        currentRunId: r.current_run_id,
        revision: r.revision,
        launch: parseLaunch(r.launch),
      }),
    );
    const runs = new Map<string, RunRow>();
    for (const p of panes) {
      if (!p.currentRunId) continue;
      const run = this.getRun(p.currentRunId);
      if (run) runs.set(p.id, run);
    }
    // Windows whose every pane is closed are not part of the topology either.
    const open = new Set(panes.map((p) => p.windowId));
    return { workspace, windows: windows.filter((w) => open.has(w.id)), panes, runs };
  }

  getRun(id: string): RunRow | null {
    const r = this.db.prepare("SELECT * FROM workspace_runs WHERE id = ?").get(id) as
      | {
          id: string;
          pane_id: string;
          provider: string | null;
          conversation_id: string | null;
          pid: number | null;
          process_birth: string | null;
          state: string;
          started_at: number;
          ended_at: number | null;
          exit_code: number | null;
          profile_revision: number | null;
          ended_reason: string | null;
        }
      | undefined;
    if (!r) return null;
    return {
      id: r.id,
      paneId: r.pane_id,
      provider: r.provider,
      conversationId: r.conversation_id,
      pid: r.pid,
      processBirth: r.process_birth,
      state: oneOf<RunState>(RUN_STATES, r.state, "unknown"),
      startedAt: r.started_at,
      endedAt: r.ended_at,
      exitCode: r.exit_code,
      profileRevision: r.profile_revision,
      endedReason:
        r.ended_reason === "closed" || r.ended_reason === "stopped" ? r.ended_reason : null,
    };
  }

  /**
   * Whether any workspace run that may still be alive carries this
   * conversation: a second writer for it must not be started in another pane.
   */
  conversationInUse(conversationId: string): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM workspace_runs r JOIN workspace_panes p ON p.current_run_id = r.id
            WHERE r.conversation_id = ? AND p.closed_at IS NULL
              AND r.state IN ('starting', 'running', 'unknown', 'unbound') LIMIT 1`,
        )
        .get(conversationId) !== undefined
    );
  }

  /** A pane added to an existing window or a new one, before tmux is asked for it. */
  insertPane(input: {
    workspaceId: string;
    window: Pick<WindowRow, "id" | "name" | "position"> | null;
    windowId: string;
    pane: Pick<PaneRow, "id" | "role" | "label" | "launch">;
  }): void {
    if (input.window) {
      this.db
        .prepare(
          "INSERT INTO workspace_windows (id, workspace_id, name, position) VALUES (?, ?, ?, ?)",
        )
        .run(input.window.id, input.workspaceId, input.window.name, input.window.position);
    }
    this.db
      .prepare(
        "INSERT INTO workspace_panes (id, window_id, role, label, launch) VALUES (?, ?, ?, ?, ?)",
      )
      .run(
        input.pane.id,
        input.windowId,
        input.pane.role,
        input.pane.label,
        input.pane.launch ? JSON.stringify(input.pane.launch) : null,
      );
  }

  nextWindowPosition(workspaceId: string): number {
    const r = this.db
      .prepare("SELECT MAX(position) AS m FROM workspace_windows WHERE workspace_id = ?")
      .get(workspaceId) as { m: number | null };
    return (r.m ?? -1) + 1;
  }

  /** Takes a pane out of the topology. Its runs are kept. */
  closePane(paneId: string, now: number): void {
    this.db.prepare("UPDATE workspace_panes SET closed_at = ? WHERE id = ?").run(now, paneId);
  }

  /** The workspace a pane belongs to, closed or not. */
  workspaceOf(paneId: string): string | null {
    const r = this.db
      .prepare(
        `SELECT w.workspace_id AS id FROM workspace_panes p
           JOIN workspace_windows w ON w.id = p.window_id WHERE p.id = ?`,
      )
      .get(paneId) as { id: string } | undefined;
    return r?.id ?? null;
  }

  /** Writes a reconciled record back. Bumps the revision only when `bump`. */
  saveRecord(rec: WorkspaceRecord, bump: boolean, now: number): WorkspaceRow {
    const w = rec.workspace;
    const revision = bump ? w.revision + 1 : w.revision;
    this.db
      .prepare(
        `UPDATE workspaces SET state = ?, revision = ?, stale = ?, tmux_session_id = ?,
           server_ref = ?, server_generation = ?, server_instance = ?, drift = ?,
           observed_at = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        w.state,
        revision,
        w.stale ? 1 : 0,
        w.tmuxSessionId,
        w.serverRef,
        w.serverGeneration,
        w.serverInstance,
        JSON.stringify(w.drift),
        w.observedAt,
        now,
        w.id,
      );
    const upWin = this.db.prepare(
      "UPDATE workspace_windows SET tmux_window_id = ?, server_generation = ? WHERE id = ?",
    );
    for (const win of rec.windows) upWin.run(win.tmuxWindowId, win.serverGeneration, win.id);
    const upPane = this.db.prepare(
      `UPDATE workspace_panes SET tmux_pane_id = ?, server_generation = ?, current_run_id = ?,
         revision = ? WHERE id = ?`,
    );
    for (const p of rec.panes) {
      upPane.run(p.tmuxPaneId, p.serverGeneration, p.currentRunId, p.revision, p.id);
    }
    const upsertRun = this.db.prepare(
      `INSERT INTO workspace_runs (id, pane_id, provider, conversation_id, pid, process_birth,
         state, started_at, ended_at, exit_code, profile_revision, ended_reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET state = excluded.state, ended_at = excluded.ended_at,
         exit_code = excluded.exit_code, pid = excluded.pid, process_birth = excluded.process_birth,
         conversation_id = excluded.conversation_id, ended_reason = excluded.ended_reason`,
    );
    for (const r of rec.runs.values()) upsertRun.run(...runParams(r));
    return { ...w, revision, updatedAt: now };
  }

  // ── operations ────────────────────────────────────────────────────────────

  getOperation(operationId: string): OperationRow | null {
    const r = this.db
      .prepare("SELECT * FROM workspace_operations WHERE operation_id = ?")
      .get(operationId) as
      | {
          operation_id: string;
          principal_id: string;
          workspace_id: string | null;
          kind: string;
          request_hash: string;
          state: string;
          result: string | null;
          created_at: number;
          updated_at: number;
          target: string | null;
        }
      | undefined;
    if (!r) return null;
    return {
      target: r.target,
      operationId: r.operation_id,
      principalId: r.principal_id,
      workspaceId: r.workspace_id,
      kind: r.kind,
      requestHash: r.request_hash,
      state: oneOf<OperationState>(
        ["pending", "succeeded", "failed", "unknown"],
        r.state,
        "unknown",
      ),
      result: r.result,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  insertOperation(
    op: Omit<OperationRow, "result" | "updatedAt" | "target"> & {
      target?: string | null;
    },
  ): void {
    this.db
      .prepare(
        `INSERT INTO workspace_operations
           (operation_id, principal_id, workspace_id, kind, request_hash, state, created_at,
            updated_at, target)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        op.operationId,
        op.principalId,
        op.workspaceId,
        op.kind,
        op.requestHash,
        op.state,
        op.createdAt,
        op.createdAt,
        op.target ?? null,
      );
  }

  finishOperation(operationId: string, state: OperationState, result: string | null, now: number) {
    this.db
      .prepare(
        "UPDATE workspace_operations SET state = ?, result = ?, updated_at = ? WHERE operation_id = ?",
      )
      .run(state, result, now, operationId);
  }

  pendingOperations(): OperationRow[] {
    const ids = this.db
      .prepare("SELECT operation_id FROM workspace_operations WHERE state = 'pending'")
      .all() as Array<{ operation_id: string }>;
    return ids.map((r) => this.getOperation(r.operation_id)).filter((o): o is OperationRow => !!o);
  }

  // ── grants ────────────────────────────────────────────────────────────────

  createGrant(
    deviceId: string,
    scopes: WorkspaceScope[],
    now: number = Date.now(),
  ): WorkspaceGrant {
    const grantId = newGrantId();
    this.db
      .prepare(
        "INSERT INTO workspace_grants (grant_id, device_id, scopes, created_at) VALUES (?, ?, ?, ?)",
      )
      .run(grantId, deviceId, JSON.stringify(scopes), now);
    return { grantId, deviceId, scopes: [...scopes], createdAt: now, revokedAt: null };
  }

  hasScope(deviceId: string, scope: WorkspaceScope): boolean {
    const rows = this.db
      .prepare("SELECT scopes FROM workspace_grants WHERE device_id = ? AND revoked_at IS NULL")
      .all(deviceId) as Array<{ scopes: string }>;
    // `control` implies `read`: a device allowed to create a workspace may see it.
    return rows.some((r) => {
      const s = parseScopes(r.scopes);
      return s.includes(scope) || (scope === "read" && s.includes("control"));
    });
  }

  listGrants(): WorkspaceGrant[] {
    return (
      this.db
        .prepare("SELECT * FROM workspace_grants WHERE revoked_at IS NULL ORDER BY created_at")
        .all() as Array<{
        grant_id: string;
        device_id: string;
        scopes: string;
        created_at: number;
        revoked_at: number | null;
      }>
    ).map((r) => ({
      grantId: r.grant_id,
      deviceId: r.device_id,
      scopes: parseScopes(r.scopes),
      createdAt: r.created_at,
      revokedAt: r.revoked_at,
    }));
  }

  revokeGrant(grantId: string, now: number = Date.now()): boolean {
    return (
      this.db
        .prepare(
          "UPDATE workspace_grants SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL",
        )
        .run(now, grantId).changes > 0
    );
  }

  revokeGrantsForDevice(deviceId: string, now: number = Date.now()): number {
    return this.db
      .prepare(
        "UPDATE workspace_grants SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL",
      )
      .run(now, deviceId).changes;
  }

  insertRun(run: RunRow): void {
    this.db
      .prepare(
        `INSERT INTO workspace_runs (id, pane_id, provider, conversation_id, pid, process_birth,
           state, started_at, ended_at, exit_code, profile_revision, ended_reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(...runParams(run));
  }

  // ── launch profiles ───────────────────────────────────────────────────────

  getProfile(id: string): LaunchProfile | null {
    const r = this.db.prepare("SELECT * FROM workspace_launch_profiles WHERE id = ?").get(id) as
      | ProfileDb
      | undefined;
    return r ? toProfile(r) : null;
  }

  listProfiles(opts: { includeRevoked?: boolean } = {}): LaunchProfile[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM workspace_launch_profiles
          ${opts.includeRevoked ? "" : "WHERE revoked_at IS NULL"} ORDER BY id`,
      )
      .all() as ProfileDb[];
    return rows.map(toProfile).filter((p): p is LaunchProfile => p !== null);
  }

  /**
   * Approve a profile, or replace one under the next revision. Every earlier
   * revision stops being launchable at once: a request names the revision it
   * was shown, and a pane restarts only at the revision it ran.
   */
  upsertProfile(
    input: Omit<LaunchProfile, "revision" | "createdAt" | "updatedAt" | "revokedAt">,
    now: number = Date.now(),
  ): LaunchProfile {
    const prev = this.db
      .prepare("SELECT revision, created_at FROM workspace_launch_profiles WHERE id = ?")
      .get(input.id) as { revision: number; created_at: number } | undefined;
    const revision = (prev?.revision ?? 0) + 1;
    const createdAt = prev?.created_at ?? now;
    this.db
      .prepare(
        `INSERT INTO workspace_launch_profiles
           (id, revision, label, role, executable, executable_real, args, cwd_subdir,
            created_at, updated_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
         ON CONFLICT(id) DO UPDATE SET revision = excluded.revision, label = excluded.label,
           role = excluded.role, executable = excluded.executable,
           executable_real = excluded.executable_real, args = excluded.args,
           cwd_subdir = excluded.cwd_subdir, updated_at = excluded.updated_at, revoked_at = NULL`,
      )
      .run(
        input.id,
        revision,
        input.label,
        input.role,
        input.executable,
        input.executableReal,
        JSON.stringify(input.args),
        input.cwdSubdir,
        createdAt,
        now,
      );
    return this.getProfile(input.id) as LaunchProfile;
  }

  revokeProfile(id: string, now: number = Date.now()): boolean {
    return (
      this.db
        .prepare(
          "UPDATE workspace_launch_profiles SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
        )
        .run(now, id).changes > 0
    );
  }
}

function runParams(r: RunRow) {
  return [
    r.id,
    r.paneId,
    r.provider,
    r.conversationId,
    r.pid,
    r.processBirth,
    r.state,
    r.startedAt,
    r.endedAt,
    r.exitCode,
    r.profileRevision,
    r.endedReason,
  ] as const;
}
