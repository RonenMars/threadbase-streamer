import type Database from "better-sqlite3";
import { randomBytes } from "crypto";
import {
  type Drift,
  PANE_ROLES,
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
            WHERE w.workspace_id = ? ORDER BY w.position, p.id`,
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
      }),
    );
    const runs = new Map<string, RunRow>();
    const getRun = this.db.prepare("SELECT * FROM workspace_runs WHERE id = ?");
    for (const p of panes) {
      if (!p.currentRunId) continue;
      const r = getRun.get(p.currentRunId) as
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
          }
        | undefined;
      if (!r) continue;
      runs.set(p.id, {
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
      });
    }
    return { workspace, windows, panes, runs };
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
         state, started_at, ended_at, exit_code)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET state = excluded.state, ended_at = excluded.ended_at,
         exit_code = excluded.exit_code, pid = excluded.pid, process_birth = excluded.process_birth,
         conversation_id = excluded.conversation_id`,
    );
    for (const r of rec.runs.values()) {
      upsertRun.run(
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
      );
    }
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
        }
      | undefined;
    if (!r) return null;
    return {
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

  insertOperation(op: Omit<OperationRow, "result" | "updatedAt">): void {
    this.db
      .prepare(
        `INSERT INTO workspace_operations
           (operation_id, principal_id, workspace_id, kind, request_hash, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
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
           state, started_at, ended_at, exit_code) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        run.id,
        run.paneId,
        run.provider,
        run.conversationId,
        run.pid,
        run.processBirth,
        run.state,
        run.startedAt,
        run.endedAt,
        run.exitCode,
      );
  }
}
