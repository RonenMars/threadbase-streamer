-- One row per multi-agent session the streamer started: which flow it runs,
-- the caller's retry key, and how its latest run went.
--
-- runtime.db rather than cache.db: nothing on disk can rebuild a retry key, and
-- a repeated start has to be recognised after a restart.
--
-- The row is written before the workflow is started. retry_key is NULL for a
-- start that sent none; SQLite lets any number of NULLs share a UNIQUE column.
-- request_hash covers the project, the first message and the flow or
-- definition, so a reused key with a different request is caught.
-- first_message and definition are kept only while a request awaits approval.
CREATE TABLE IF NOT EXISTS agent_runs (
  session_id      TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  project_path    TEXT NOT NULL,
  flow_name       TEXT,
  flow_version    TEXT,
  workflow_id     TEXT NOT NULL,
  retry_key       TEXT UNIQUE,
  request_hash    TEXT NOT NULL,
  status          TEXT NOT NULL,
  latest_turn_id  TEXT,
  latest_ending   TEXT,
  first_message   TEXT,
  definition      TEXT,
  created_at      INTEGER NOT NULL
);
