-- Full-text index over whole conversations (message text, thinking, tool
-- payloads and metadata), replacing the 5,000-character bodies the in-memory
-- search keeps. Rebuildable from the transcripts; SearchIndex.rebuild() re-runs
-- this file after dropping the three tables.

-- FTS5 can only seek by MATCH or rowid, so the path lookup lives here.
CREATE TABLE IF NOT EXISTS conversation_fts_docs (
  doc_id      INTEGER PRIMARY KEY, -- = conversation_fts.rowid
  file_path   TEXT NOT NULL UNIQUE,
  mtime_ms    REAL NOT NULL,       -- stat taken BEFORE the file was read
  file_size   INTEGER NOT NULL,
  doc_version INTEGER NOT NULL     -- the scanner's SEARCH_DOC_VERSION at write time
);

-- detail stays at the default (full): quoted terms such as "busy_timeout" become
-- phrases, and FTS5 rejects phrase queries under any other detail.
CREATE VIRTUAL TABLE IF NOT EXISTS conversation_fts USING fts5(
  text, thinking, tools,
  project_name, session_name, session_id, branch, model, tool_names,
  tokenize = 'unicode61'
);
-- Column weights, so queries use plain ORDER BY rank.
INSERT INTO conversation_fts(conversation_fts, rank)
  VALUES ('rank', 'bm25(10.0, 2.0, 1.0, 5.0, 5.0, 5.0, 3.0, 1.0, 1.0)');

-- One row: the index is complete for this doc_version.
CREATE TABLE IF NOT EXISTS conversation_fts_state (
  id           INTEGER PRIMARY KEY CHECK (id = 1),
  doc_version  INTEGER NOT NULL,
  completed_at INTEGER NOT NULL
);
