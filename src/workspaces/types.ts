export const WORKSPACE_STATES = [
  "provisioning",
  "active",
  "degraded",
  "unavailable",
  "stopped",
  "archived",
] as const;
export type WorkspaceState = (typeof WORKSPACE_STATES)[number];

export const RUN_STATES = [
  "starting",
  "running",
  "exited",
  "failed",
  "unknown",
  "unbound",
] as const;
export type RunState = (typeof RUN_STATES)[number];

/**
 * `placeholder` is the inert first pane a workspace is provisioned with
 * (`tail -f /dev/null`): tmux needs a process to create a session, and a
 * shell would be a remotely reachable one. The other roles arrive with
 * process launch in phase 2.
 */
export const PANE_ROLES = [
  "placeholder",
  "agent",
  "dev-server",
  "test",
  "logs",
  "terminal",
] as const;
export type PaneRole = (typeof PANE_ROLES)[number];

/** Why observed topology differs from the stored definition. Never auto-repaired. */
export type DriftKind =
  | "pane_missing"
  | "pane_moved"
  | "process_replaced"
  | "identity_unverified"
  | "unmanaged_pane"
  | "linked_window"
  | "session_marker_mismatch";

export interface Drift {
  kind: DriftKind;
  /** Logical pane id, when the drift concerns one of ours. */
  paneId?: string;
}

export interface WorkspaceRow {
  id: string;
  name: string;
  projectPath: string;
  ownership: "managed";
  state: WorkspaceState;
  revision: number;
  stale: boolean;
  tmuxSessionName: string;
  tmuxSessionId: string | null;
  serverRef: string | null;
  serverGeneration: string | null;
  serverInstance: string | null;
  drift: Drift[];
  observedAt: number | null;
  createdAt: number;
  updatedAt: number;
  archivedAt: number | null;
}

export interface WindowRow {
  id: string;
  workspaceId: string;
  name: string;
  position: number;
  tmuxWindowId: string | null;
  serverGeneration: string | null;
}

export interface PaneRow {
  id: string;
  windowId: string;
  role: PaneRole;
  label: string;
  tmuxPaneId: string | null;
  serverGeneration: string | null;
  currentRunId: string | null;
  revision: number;
}

export interface RunRow {
  id: string;
  paneId: string;
  provider: string | null;
  conversationId: string | null;
  pid: number | null;
  processBirth: string | null;
  state: RunState;
  startedAt: number;
  endedAt: number | null;
  exitCode: number | null;
}

export interface WorkspaceRecord {
  workspace: WorkspaceRow;
  windows: WindowRow[];
  panes: PaneRow[];
  /** Current run per pane, keyed by pane id. */
  runs: Map<string, RunRow>;
}

/**
 * What crosses the API. No socket path, tmux id, pid, executable or argv:
 * those stay on the machine (spec §8.2).
 */
export interface WorkspaceSnapshot {
  id: string;
  name: string;
  projectPath: string;
  ownership: "managed";
  state: WorkspaceState;
  revision: number;
  stale: boolean;
  observedAt: string | null;
  drift: Drift[];
  capabilities: {
    launch: boolean;
    stop: boolean;
    restore: boolean;
    rearrange: boolean;
    attachDesktop: boolean;
  };
  windows: Array<{
    id: string;
    name: string;
    panes: Array<{
      id: string;
      role: PaneRole;
      label: string;
      runId?: string;
      processState: RunState;
      exitCode?: number;
      conversation?: { provider: string; id: string };
      capabilities: { screen: boolean; restart: boolean; close: boolean; input: boolean };
    }>;
  }>;
}

export interface WorkspaceSummary {
  id: string;
  name: string;
  projectPath: string;
  state: WorkspaceState;
  revision: number;
  stale: boolean;
  observedAt: string | null;
  paneCount: number;
}
