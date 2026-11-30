-- tmux Workspaces, phase 1: durable workspace definitions and their last
-- observed binding to the dedicated managed tmux server.
--
-- runtime.db, not cache.db: none of this is rebuildable from transcripts, and
-- a cache reset must not forget which tmux session is the user's workspace.
--
-- Desired definition and observed topology live side by side on purpose:
-- tmux ids (`$N`, `@N`, `%N`) only mean something within one server
-- generation, so every observed id is stored next to the generation it was
-- seen in, and a row whose generation is not the live one binds to nothing.
CREATE TABLE IF NOT EXISTS workspaces (
  id                 TEXT PRIMARY KEY,
  name               TEXT NOT NULL,
  project_path       TEXT NOT NULL,
  ownership          TEXT NOT NULL DEFAULT 'managed',
  state              TEXT NOT NULL,
  revision           INTEGER NOT NULL DEFAULT 0,
  stale              INTEGER NOT NULL DEFAULT 0,
  -- Opaque tmux session name (`tbw-<12 hex>`), derived from id, so an
  -- uncertain create can be found again without trusting tmux's output.
  tmux_session_name  TEXT NOT NULL,
  tmux_session_id    TEXT,
  server_ref         TEXT,
  server_generation  TEXT,
  server_instance    TEXT,
  drift              TEXT NOT NULL DEFAULT '[]',
  observed_at        INTEGER,
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL,
  archived_at        INTEGER
);

CREATE TABLE IF NOT EXISTS workspace_windows (
  id             TEXT PRIMARY KEY,
  workspace_id   TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name           TEXT NOT NULL,
  position       INTEGER NOT NULL,
  tmux_window_id TEXT,
  server_generation TEXT
);
CREATE INDEX IF NOT EXISTS idx_workspace_windows_ws ON workspace_windows (workspace_id);

CREATE TABLE IF NOT EXISTS workspace_panes (
  id                TEXT PRIMARY KEY,
  window_id         TEXT NOT NULL REFERENCES workspace_windows(id) ON DELETE CASCADE,
  role              TEXT NOT NULL,
  label             TEXT NOT NULL,
  tmux_pane_id      TEXT,
  server_generation TEXT,
  current_run_id    TEXT,
  revision          INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_workspace_panes_window ON workspace_panes (window_id);
-- One logical pane per physical pane per server generation.
CREATE UNIQUE INDEX IF NOT EXISTS idx_workspace_panes_physical
  ON workspace_panes (server_generation, tmux_pane_id)
  WHERE tmux_pane_id IS NOT NULL;

-- One row per launch attempt. Restart means a new row; exits are kept.
CREATE TABLE IF NOT EXISTS workspace_runs (
  id            TEXT PRIMARY KEY,
  pane_id       TEXT NOT NULL REFERENCES workspace_panes(id) ON DELETE CASCADE,
  provider      TEXT,
  conversation_id TEXT,
  pid           INTEGER,
  process_birth TEXT,
  state         TEXT NOT NULL,
  started_at    INTEGER NOT NULL,
  ended_at      INTEGER,
  exit_code     INTEGER
);
CREATE INDEX IF NOT EXISTS idx_workspace_runs_pane ON workspace_runs (pane_id);

-- Idempotency receipts for mutations. A replayed operation id with the same
-- request returns the stored outcome instead of touching tmux again.
CREATE TABLE IF NOT EXISTS workspace_operations (
  operation_id  TEXT PRIMARY KEY,
  principal_id  TEXT NOT NULL,
  workspace_id  TEXT,
  kind          TEXT NOT NULL,
  request_hash  TEXT NOT NULL,
  state         TEXT NOT NULL,
  result        TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);

-- Local grants: which paired device may read or control workspaces. Made only
-- on the machine (`tb-streamer workspaces grant`), never over the API, and
-- never for the shared API key.
CREATE TABLE IF NOT EXISTS workspace_grants (
  grant_id    TEXT PRIMARY KEY,
  device_id   TEXT NOT NULL,
  scopes      TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  revoked_at  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_workspace_grants_device ON workspace_grants (device_id);
