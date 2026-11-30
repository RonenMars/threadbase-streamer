import { isPaneId, type TmuxExec } from "./client";

export interface PaneRecord {
  paneId: `%${number}`;
  panePid: number;
  /** Without the `/dev/` prefix, to compare with `ps -o tty=`. */
  paneTty: string;
  dead: boolean;
  inMode: boolean;
}

/**
 * Only numeric fields and the tty path, which tmux derives from the kernel.
 * Display names (session, window, title, current command) are user- or
 * program-controlled and may carry the separator, so they are not identity and
 * are not read at all.
 */
const PANE_FORMAT = "#{pane_id}|#{pane_pid}|#{pane_tty}|#{pane_dead}|#{pane_in_mode}";

const TTY = /^\/dev\/([A-Za-z0-9._/-]{1,64})$/;

export function parsePaneList(stdout: string): PaneRecord[] {
  const byId = new Map<string, PaneRecord>();
  for (const line of stdout.split("\n")) {
    const parts = line.split("|");
    if (parts.length !== 5) continue;
    const [paneId, pid, tty, dead, mode] = parts;
    const ttyMatch = TTY.exec(tty);
    if (!isPaneId(paneId) || !/^\d+$/.test(pid) || !ttyMatch) continue;
    // A window linked into several sessions lists its panes once per link.
    byId.set(paneId, {
      paneId,
      panePid: Number(pid),
      paneTty: ttyMatch[1],
      dead: dead === "1",
      inMode: mode === "1",
    });
  }
  return [...byId.values()];
}

export interface TopologyPane {
  sessionId: `$${number}`;
  windowId: `@${number}`;
  paneId: `%${number}`;
  panePid: number;
  dead: boolean;
  /** Only meaningful when `dead`; null when tmux did not record one. */
  deadStatus: number | null;
  /** The window is linked into more than one session. */
  windowLinked: boolean;
  /** `@threadbase_pane_id`, if it looks like one of ours. A hint, never authority. */
  paneMarker: string | null;
}

export interface TopologySession {
  sessionId: `$${number}`;
  /** `@threadbase_workspace_id`, if it looks like one of ours. A hint, never authority. */
  workspaceMarker: string | null;
}

/** Markers are UUIDs we wrote; anything else (a user's own value) reads as absent. */
const MARKER = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Fixed numeric fields first, then the one user-option field last, so a
 * marker holding the separator cannot shift the fields before it.
 */
const TOPOLOGY_FORMAT =
  "#{session_id}|#{window_id}|#{pane_id}|#{pane_pid}|#{pane_dead}|#{pane_dead_status}|#{window_linked}|#{@threadbase_pane_id}";
const SESSION_FORMAT = "#{session_id}|#{@threadbase_workspace_id}";

function marker(raw: string): string | null {
  return MARKER.test(raw) ? raw : null;
}

export function parseTopology(stdout: string): TopologyPane[] {
  const out: TopologyPane[] = [];
  const seen = new Set<string>();
  for (const line of stdout.split("\n")) {
    const parts = line.split("|");
    if (parts.length < 8) continue;
    const [sid, wid, pid, ppid, dead, status, linked] = parts;
    const rest = parts.slice(7).join("|");
    if (!/^\$\d{1,9}$/.test(sid) || !/^@\d{1,9}$/.test(wid) || !isPaneId(pid)) continue;
    if (!/^\d+$/.test(ppid)) continue;
    // `-a` lists a linked window once per session; keep each (session, pane) once.
    const key = `${sid}${pid}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      sessionId: sid as `$${number}`,
      windowId: wid as `@${number}`,
      paneId: pid,
      panePid: Number(ppid),
      dead: dead === "1",
      deadStatus: /^\d+$/.test(status) ? Number(status) : null,
      windowLinked: linked === "1",
      paneMarker: marker(rest),
    });
  }
  return out;
}

export function parseSessions(stdout: string): TopologySession[] {
  const out: TopologySession[] = [];
  for (const line of stdout.split("\n")) {
    const i = line.indexOf("|");
    if (i < 0) continue;
    const sid = line.slice(0, i);
    if (!/^\$\d{1,9}$/.test(sid)) continue;
    out.push({ sessionId: sid as `$${number}`, workspaceMarker: marker(line.slice(i + 1)) });
  }
  return out;
}

export async function listTopology(
  exec: TmuxExec,
  socketPath: string,
): Promise<{ sessions: TopologySession[]; panes: TopologyPane[] }> {
  const sessions = parseSessions(await exec(socketPath, ["list-sessions", "-F", SESSION_FORMAT]));
  const panes = parseTopology(await exec(socketPath, ["list-panes", "-a", "-F", TOPOLOGY_FORMAT]));
  return { sessions, panes };
}

export async function listPanes(exec: TmuxExec, socketPath: string): Promise<PaneRecord[]> {
  return parsePaneList(await exec(socketPath, ["list-panes", "-a", "-F", PANE_FORMAT]));
}
