-- tmux Workspaces, phase 2: process lifecycle.
--
-- Additive only. A build without phase 2 ignores every column and table here,
-- and rolling back deletes no workspace definition and stops no process.

-- Locally approved launch definitions. Written only by
-- `tb-streamer workspaces profile add` on the machine, never over the API.
-- Re-adding an id replaces it under a new revision, and a launch or restart
-- names the revision it was approved at: any change to the executable, argv
-- or cwd scope invalidates every earlier approval.
CREATE TABLE IF NOT EXISTS workspace_launch_profiles (
  id              TEXT PRIMARY KEY,
  revision        INTEGER NOT NULL,
  label           TEXT NOT NULL,
  role            TEXT NOT NULL,
  -- Absolute path as approved, and its realpath at approval time. A symlink
  -- retargeted since (an upgrade, a swapped binary) no longer matches.
  executable      TEXT NOT NULL,
  executable_real TEXT NOT NULL,
  -- JSON array of the arguments after the executable. No environment values:
  -- a profile that needs a secret resolves it itself at run time.
  args            TEXT NOT NULL,
  -- Relative to the workspace's project path; '' is the project root.
  cwd_subdir      TEXT NOT NULL DEFAULT '',
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  revoked_at      INTEGER
);

-- What a pane was launched with, so a restart relaunches exactly that (after
-- re-checking it) and nothing a request could change. JSON; null for the
-- phase 1 placeholder.
ALTER TABLE workspace_panes ADD COLUMN launch TEXT;
-- A pane closed through the API. Closed panes leave the topology but keep
-- their run history.
ALTER TABLE workspace_panes ADD COLUMN closed_at INTEGER;

-- The profile revision a run was started from, and why a run ended when the
-- streamer ended it ('closed' | 'stopped'); null for an exit tmux reported.
ALTER TABLE workspace_runs ADD COLUMN profile_revision INTEGER;
ALTER TABLE workspace_runs ADD COLUMN ended_reason TEXT;

-- The logical pane an operation acts on, so a pending launch/restart/close
-- the streamer died in the middle of can be settled by that pane's markers.
ALTER TABLE workspace_operations ADD COLUMN target TEXT;
CREATE INDEX IF NOT EXISTS idx_workspace_operations_state ON workspace_operations (state);
