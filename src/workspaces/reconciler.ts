import type { TopologyPane, TopologySession } from "../tmux/pane-inventory";
import type { LiveServer } from "./managed-server";
import type { Drift, RunRow, WorkspaceRecord } from "./types";

/**
 * What one inventory pass saw on the managed server.
 *
 * `absent` is proof (no socket, or "no server running" on it); `unreachable`
 * is not (a timeout, an untrusted socket). They lead to different states,
 * because a missing server and one we could not ask are not the same fact.
 */
export type Observation =
  | { kind: "unreachable" }
  | { kind: "absent" }
  | {
      kind: "live";
      server: LiveServer;
      sessions: TopologySession[];
      panes: TopologyPane[];
      /** OS start identity per live pane pid; null when unreadable. */
      startTokens: Map<number, string | null>;
    };

export interface ReconcileResult {
  record: WorkspaceRecord;
  /** Anything a client would see differently; drives the revision bump. */
  changed: boolean;
}

function clone(rec: WorkspaceRecord): WorkspaceRecord {
  return {
    workspace: { ...rec.workspace, drift: [...rec.workspace.drift] },
    windows: rec.windows.map((w) => ({ ...w })),
    panes: rec.panes.map((p) => ({ ...p })),
    runs: new Map([...rec.runs].map(([k, v]) => [k, { ...v }])),
  };
}

function fingerprint(rec: WorkspaceRecord): string {
  const w = rec.workspace;
  return JSON.stringify([
    w.state,
    w.stale,
    w.drift,
    w.tmuxSessionId,
    w.serverGeneration,
    rec.panes.map((p) => [p.id, p.tmuxPaneId, p.serverGeneration]),
    [...rec.runs.values()].map((r) => [r.id, r.state, r.exitCode, r.pid]),
  ]);
}

/** A run whose process we can no longer account for. Never "exited": we did not see it exit. */
function lose(run: RunRow | undefined): void {
  if (run && (run.state === "running" || run.state === "starting")) run.state = "unknown";
}

/**
 * Join stored definitions to what the server shows. Pure: it reads an
 * observation and returns a record. It has no way to start, kill or recreate
 * anything, which is the spec's "no implicit launch during recovery" by
 * construction rather than by discipline.
 */
export function reconcileWorkspace(
  input: WorkspaceRecord,
  obs: Observation,
  now: number,
): ReconcileResult {
  const before = fingerprint(input);
  const rec = clone(input);
  const ws = rec.workspace;
  if (ws.state === "archived" || ws.archivedAt != null) return { record: rec, changed: false };

  const finish = (): ReconcileResult => {
    ws.observedAt = now;
    return { record: rec, changed: fingerprint(rec) !== before };
  };

  // Never bound to a tmux session: a create that has not finished. Only the
  // create path (or its recovery) may bind it; reconciliation must not guess.
  if (!ws.tmuxSessionId && ws.state === "provisioning") return finish();

  if (obs.kind === "unreachable") {
    // Keep the last-known topology; it is stale, not gone.
    if (ws.state !== "stopped") ws.state = "unavailable";
    ws.stale = true;
    return finish();
  }

  const stop = (): ReconcileResult => {
    ws.state = "stopped";
    ws.stale = false;
    ws.drift = [];
    for (const r of rec.runs.values()) lose(r);
    return finish();
  };

  if (obs.kind === "absent") return stop();

  const { server } = obs;
  // tmux ids only mean something within one server generation. A different
  // generation (restart, reboot, a new server on the same path) holds none of
  // our panes, whatever ids or markers it shows.
  if (ws.serverGeneration && ws.serverGeneration !== server.generation) return stop();
  if (ws.serverInstance && ws.serverInstance !== server.instance) return stop();

  const session = obs.sessions.find((s) => s.sessionId === ws.tmuxSessionId);
  if (!session) return stop();

  const drift: Drift[] = [];
  if (session.workspaceMarker !== ws.id) drift.push({ kind: "session_marker_mismatch" });

  const sessionPanes = obs.panes.filter((p) => p.sessionId === session.sessionId);
  const ours = new Set<string>();
  for (const pane of rec.panes) {
    const run = rec.runs.get(pane.id);
    if (!pane.tmuxPaneId || pane.serverGeneration !== server.generation) {
      // Bound in an earlier generation, or never: nothing on this server is it.
      lose(run);
      continue;
    }
    ours.add(pane.tmuxPaneId);
    const seen = sessionPanes.find((p) => p.paneId === pane.tmuxPaneId);
    if (!seen) {
      const elsewhere = obs.panes.some((p) => p.paneId === pane.tmuxPaneId);
      drift.push({ kind: elsewhere ? "pane_moved" : "pane_missing", paneId: pane.id });
      lose(run);
      continue;
    }
    if (seen.windowLinked) drift.push({ kind: "linked_window", paneId: pane.id });
    if (seen.paneMarker !== null && seen.paneMarker !== pane.id) {
      drift.push({ kind: "process_replaced", paneId: pane.id });
    }

    if (seen.dead) {
      if (run && run.state !== "exited" && run.state !== "failed") {
        run.state = seen.deadStatus === null || seen.deadStatus === 0 ? "exited" : "failed";
        run.exitCode = seen.deadStatus;
        run.endedAt ??= now;
      }
      continue;
    }
    if (!run || run.pid !== seen.panePid) {
      // A live process we did not launch (e.g. `respawn-pane` from the desktop).
      drift.push({ kind: "process_replaced", paneId: pane.id });
      if (run && run.state !== "exited" && run.state !== "failed") run.state = "unbound";
      continue;
    }
    const token = obs.startTokens.get(seen.panePid) ?? null;
    if (token === null || run.processBirth === null) {
      drift.push({ kind: "identity_unverified", paneId: pane.id });
      run.state = "unknown";
    } else if (token !== run.processBirth) {
      // Same pid, different process: a reused pid.
      drift.push({ kind: "process_replaced", paneId: pane.id });
      run.state = "unbound";
    } else {
      run.state = "running";
    }
  }
  if (sessionPanes.some((p) => !ours.has(p.paneId))) drift.push({ kind: "unmanaged_pane" });

  ws.drift = drift;
  ws.state = drift.length > 0 ? "degraded" : "active";
  ws.stale = false;
  ws.serverRef = server.serverRef;
  return finish();
}
