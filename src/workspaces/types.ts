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

/**
 * What a pane was launched with, stored so a restart relaunches exactly this
 * after re-checking it, never anything a request names. Never holds argv:
 * a profile is referenced by id and revision, an agent by provider and the
 * options that were validated at launch.
 */
export type PaneLaunch =
  | { kind: "approved-profile"; profileId: string; revision: number }
  | {
      kind: "agent";
      provider: "claude-code" | "codex-cli";
      model?: string;
      effort?: string;
    };

export interface PaneRow {
  id: string;
  windowId: string;
  role: PaneRole;
  label: string;
  tmuxPaneId: string | null;
  serverGeneration: string | null;
  currentRunId: string | null;
  revision: number;
  launch: PaneLaunch | null;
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
  profileRevision: number | null;
  /** Set when the streamer ended the run itself; null for an exit tmux reported. */
  endedReason: "closed" | "stopped" | null;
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

/** A process a close or stop would end, as shown in its impact preview. */
export interface ImpactPane {
  paneId: string;
  role: PaneRole;
  label: string;
  processState: RunState;
  /** Live processes in the pane: its own and every descendant. 0 for a dead pane. */
  processCount: number;
  conversation?: { provider: string; id: string };
}

export interface ImpactPreview {
  /** Single-use, bound to this device, workspace, target and revision. */
  confirmationToken: string;
  expiresAt: string;
  revision: number;
  panes: ImpactPane[];
  /** Closing the last pane ends the tmux session, and so the workspace. */
  endsWorkspace: boolean;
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
