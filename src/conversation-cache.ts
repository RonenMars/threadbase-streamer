import {
  type ConversationMessage,
  type ConversationMeta,
  createJsonlParseState,
  type FileStatEntry,
  type JsonlParseState,
  parseCopilotJsonlLine,
  parseCursorJsonlLine,
  parseGrokJsonlLine,
  parseJsonlLine,
} from "@threadbase-sh/scanner";
import Database from "better-sqlite3";
import { closeSync, existsSync, mkdirSync, openSync, readSync, type Stats, statSync } from "fs";
import { open as openAsync } from "fs/promises";
import { basename, dirname } from "path";
import { setImmediate as yieldToEventLoop } from "timers/promises";
import { instrumentDatabase, labelStatements } from "./db/query-timing";
import { runSqliteMigrations } from "./db/sqlite-migrate";
import { isGrokHistoryPath } from "./grok-transcript-watch";
import { getLogger } from "./logger";
import {
  CLAUDE_CODE_PROVIDER,
  CODEX_CLI_PROVIDER,
  COPILOT_PROVIDER,
  CURSOR_PROVIDER,
  canonicalizeProviderName,
  GROK_BUILD_PROVIDER,
  LEGACY_CURSOR_PROVIDER,
  type ProviderName,
} from "./providers";
import {
  ConversationClassifier,
  classifyConversationFile,
} from "./services/conversations/classification";
import {
  DEFAULT_AGENT_ENTRYPOINTS,
  isAgentFile,
  isAgentLine,
} from "./services/conversations/isAgentConversation";
import { SearchIndex } from "./services/search/search-index";
import { canonicalizeFilePath } from "./utils/canonicalizeFilePath";
import { parseCodexMessageAt } from "./utils/codexConversationLine";
import { fileIdentity, type LineSpan, splitCompleteLines } from "./utils/fileIdentity";
import { resolveProjectRoot } from "./utils/resolveProjectRoot";

export interface ConversationCacheOptions {
  includeSubagentSessions?: boolean;
  // When true, drop conversations whose JSONL came from an agent entrypoint.
  // Default false to preserve legacy behavior.
  filterAgentConversations?: boolean;
  // Set of `entrypoint` values to treat as agent traffic. Defaults to
  // DEFAULT_AGENT_ENTRYPOINTS ({ sdk-cli, sdk-py, claude-vscode }).
  agentEntrypoints?: ReadonlySet<string>;
  // Fired the first time an agent JSONL is detected for a given file path
  // (from updateFromLine). Lets the server unwatch the file.
  onAgentFileDetected?: (filePath: string) => void;
  // Fired after a sub-agent row is written (live tail, scanner upsert or
  // reclassification) with its parent's id, so the server can tell clients the
  // parent's count may have moved. A hint only: it fires for unchanged rows too.
  onSubagentRow?: (parentId: string) => void;
}

export interface ConversationListItem {
  hasMessages?: boolean | null;
  isSubagent?: boolean | null;
  parentConversationId?: string | null;
  id: string;
  filePath: string;
  projectId: string | null;
  projectPath: string | null;
  /** Main checkout the cwd belongs to; null until resolved from disk. */
  projectRoot?: string | null;
  /** The cwd when it is a linked worktree of `projectRoot`; null otherwise. */
  worktreePath?: string | null;
  projectName: string | null;
  title: string | null;
  model: string | null;
  account: string | null;
  branch: string | null;
  messageCount: number;
  lastActivity: string;
  firstMessage: string | null;
  lastMessage: string | null;
  preview: string | null;
  source: string | null;
  provider: ProviderName;
  isImportedFromClaude: boolean;
  isImportedFromCodex: boolean;
  isImportedFromCursor: boolean;
  /** Team a Claude teammate transcript belongs to; null for a lead or any plain session. */
  teamName: string | null;
  /** ISO timestamp if soft-deleted from the cache, else null. The JSONL is untouched. */
  deletedAt: string | null;
}

export type ConversationInclude = "all" | "conversations" | "subagents";

export interface ConversationListFilters {
  project?: string;
  provider?: string;
  include?: ConversationInclude;
  /** Only this conversation's sub-agents. Overrides `include`: asking for a parent's children is explicit. */
  parent?: string;
  isImportedFromClaude?: boolean;
  isImportedFromCodex?: boolean;
  isImportedFromCursor?: boolean;
}

export interface CachedTailMessage {
  role: string;
  timestamp: string;
  text: string;
  content?: unknown[];
}

export interface CachedTail {
  conversationId: string;
  messages: CachedTailMessage[];
  tailSize: number;
}

/** A row of `conversation_file_state` — per-file offset-index resume state. */
export interface FileStateRow {
  path: string;
  identity: string;
  size: number;
  mtime_ms: number;
  byte_offset: number;
  last_message_index: number;
}

/** A row of `conversation_message_index` — one indexed message's byte span. */
export interface MessageIndexRow {
  conversation_id: string;
  message_index: number;
  byte_offset: number;
  byte_length: number;
  uuid: string | null;
  role: string | null;
  ts: number | null;
}

export interface ScannerMeta {
  id: string;
  sessionId?: string;
  filePath: string;
  projectPath?: string;
  projectName?: string;
  /** Set by scanner >= 0.26 from projectPath; see readProjectRoot. */
  projectRoot?: string | null;
  worktreePath?: string | null;
  title?: string;
  // The scanner emits the derived conversation name as `sessionName`; the cache
  // stores it in the `title` column. Callers pass the scanner's ConversationMeta
  // directly, so accept both here and prefer sessionName when title is absent.
  sessionName?: string;
  model?: string;
  account?: string;
  gitBranch?: string;
  messageCount?: number;
  timestamp?: string;
  firstMessage?: unknown;
  lastMessage?: unknown;
  preview?: string;
  provider?: ProviderName;
  isImportedFromClaude?: boolean;
  isImportedFromCodex?: boolean;
  isImportedFromCursor?: boolean;
  teamName?: string | null;
  nameSlots?: { slug?: string; userTitle?: string; toolTitle?: string; lastPrompt?: string };
  /** The last user message, set by every provider apart from the name slots. */
  lastPrompt?: string;
}

interface MetaRow {
  has_messages: number | null;
  is_subagent: number | null;
  parent_conversation_id: string | null;
  id: string;
  file_path: string;
  project_id: string | null;
  project_path: string | null;
  project_root: string | null;
  worktree_path: string | null;
  project_name: string | null;
  title: string | null;
  model: string | null;
  account: string | null;
  branch: string | null;
  message_count: number;
  last_activity: number | null;
  first_message: string | null;
  last_message: string | null;
  preview: string | null;
  source: string | null;
  provider: ProviderName;
  updated_at: number;
  scanner_meta_json: string | null;
  is_imported_from_claude: number;
  is_imported_from_codex: number;
  is_imported_from_cursor: number;
  team_name: string | null;
  deleted_at: number | null;
}

interface TailRow {
  conversation_id: string;
  messages_json: string;
  tail_size: number;
  updated_at: number;
}

type ContentBlock = { type: string; text?: string; [key: string]: unknown };

interface JsonlLine {
  role?: string;
  type?: string;
  timestamp?: string;
  // Set by Claude Code / Agent SDK on every real message line. "cli" = human
  // interactive Claude Code; "sdk-cli"/"sdk-py" = Claude Agent SDK / claude-mem /
  // hooks.
  entrypoint?: string;
  // Project context: the scanner sets `cwd` from any line that carries it
  // (attachment, metadata, user, assistant). The live watcher must do the
  // same — otherwise skeleton rows persist with NULL project_path.
  cwd?: string;
  slug?: string;
  // Real Claude JSONL emits either an array of blocks or a raw string. Normalize
  // via `normalizeContent` before consuming.
  content?: ContentBlock[] | string;
  message?: {
    role?: string;
    content?: ContentBlock[] | string;
  };
}

function rootColumns(projectPath: string | null | undefined): {
  project_root: string | null;
  worktree_path: string | null;
} {
  const r = projectPath ? resolveProjectRoot(projectPath) : null;
  return { project_root: r?.projectRoot ?? null, worktree_path: r?.worktreePath ?? null };
}

// Last three path segments — mirrors @threadbase-sh/scanner's
// `getShortProjectName`. Inlined here because the scanner does not export it.
function shortProjectName(fullPath: string): string {
  const parts = fullPath.split(/[/\\]/).filter(Boolean);
  return parts.slice(-3).join("/");
}

// Bounds on one populateTailFromFile call (see there).
const TAIL_MAX_LINE_BYTES = 1024 * 1024;
const TAIL_READ_BUDGET_BYTES = 64 * 1024 * 1024;
// Chunk size while skipping an oversized line, so a 30 MB line costs ~30 reads, not ~4000.
const TAIL_SKIP_CHUNK_BYTES = 1024 * 1024;

function normalizeContent(raw: ContentBlock[] | string | null | undefined): ContentBlock[] {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === "string") return [{ type: "text", text: raw }];
  return [];
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS conversation_meta (
  id            TEXT PRIMARY KEY,
  file_path     TEXT NOT NULL,
  project_path  TEXT,
  project_name  TEXT,
  title         TEXT,
  model         TEXT,
  account       TEXT,
  branch        TEXT,
  message_count INTEGER DEFAULT 0,
  last_activity INTEGER,
  first_message TEXT,
  last_message  TEXT,
  preview       TEXT,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_meta_last_activity ON conversation_meta(last_activity DESC);
CREATE INDEX IF NOT EXISTS idx_meta_project ON conversation_meta(project_path);
CREATE INDEX IF NOT EXISTS idx_meta_file_path ON conversation_meta(file_path);

CREATE TABLE IF NOT EXISTS conversation_tail (
  conversation_id TEXT PRIMARY KEY REFERENCES conversation_meta(id) ON DELETE CASCADE,
  messages_json   TEXT NOT NULL,
  tail_size       INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS session_names (
  session_id  TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  updated_at  INTEGER NOT NULL
);
`;

const cacheLog = getLogger("cache");

// Messages read before a window's start, solely to build parse state that is
// then discarded. Tool_use -> tool_result distance measures p50 1 and max 4
// across sampled Claude transcripts; 8 is slack, and each extra row is one
// byte-range read out of an index we already consulted.
const PARSE_STATE_LOOKBACK = 8;
// A compaction summary takes its trigger and token counts from the
// compact_boundary row before it, which is not a message and so has no index
// row. The window reads the non-message lines between the previous message and
// the summary to pick it up; this bounds that read.
// ponytail: a gap larger than this serves the summary flagged but without the
// boundary numbers. Index boundary rows if that ever shows up in practice.
const COMPACTION_GAP_MAX_BYTES = 4 * 1024 * 1024;
/** Largest stretch a watcher read may skip that extendMessageIndex reads from disk itself instead of declining into a full rebuild. */
const INLINE_GAP_MAX_BYTES = 1024 * 1024;

export class ConversationCache {
  private classifiers = new Map<string, ConversationClassifier>();
  readonly includeSubagentSessions: boolean;
  private classifyFull: Database.Statement;
  private classifyAppend: Database.Statement;
  private fileAliases: Database.Statement;
  private db: Database.Database;
  private tailSize: number;
  private fileIndex = new Map<string, string>();
  private fileIndexLoaded = false;
  // Per-file scanner parse state for the incremental offset-index writer. The
  // reducer is stateful across lines (pending tool_uses, latest timestamp), so
  // it must persist between watcher reads of the same file. Cleared on
  // truncation/backfill.
  private indexParseState = new Map<string, JsonlParseState>();
  // Single-flight guard for backfillIndex — concurrent detail requests for the
  // same cold file await one walk, not N. Entry dropped on settle.
  private backfillInFlight = new Map<string, Promise<void>>();
  // Monotonically increasing counter for tail updated_at — guarantees strict
  // ordering even when multiple updateFromLine() calls land within the same ms.
  private tailSeq = Date.now();
  // Monotonically increasing counter for session_names updated_at.
  private nameSeq = Date.now();

  private stmts: {
    getById: Database.Statement;
    getFullById: Database.Statement;
    updateMeta: Database.Statement;
    updateMetaBatch: Database.Statement;
    insertSkeleton: Database.Statement;
    backfillSkeletonProject: Database.Statement;
    upsertFull: Database.Statement;
    getTail: Database.Statement;
    hasTail: Database.Statement;
    upsertTail: Database.Statement;
    list: Database.Statement;
    count: Database.Statement;
    listByProject: Database.Statement;
    countByProject: Database.Statement;
    listByProvider: Database.Statement;
    countByProvider: Database.Statement;
    deleteById: Database.Statement;
    softDeleteById: Database.Statement;
    deleteTailById: Database.Statement;
    deleteAll: Database.Statement;
    deleteTailAll: Database.Statement;
    getIdByFilePath: Database.Statement;
    getProviderByFilePath: Database.Statement;
    allFilePaths: Database.Statement;
    allFilePathsWithTitle: Database.Statement;
    countAllRows: Database.Statement;
    allFileStats: Database.Statement;
    fileStat: Database.Statement;
    allScannerStatCacheRows: Database.Statement;
    updateScannerCache: Database.Statement;
    getFileMetadata: Database.Statement;
    upsertFileMetadata: Database.Statement;
    upsertSessionName: Database.Statement;
    getSessionName: Database.Statement;
    listSessionNames: Database.Statement;
    setConversationProjectId: Database.Statement;
    markAsStreamer: Database.Statement;
    getLatestConversation: Database.Statement;
    listConversationsForProjectBackfill: Database.Statement;
    hasOrphanProjectId: Database.Statement;
    popularProjects: Database.Statement;
    projectSummaries: Database.Statement;
    projectSummaryCount: Database.Statement;
    getFileState: Database.Statement;
    upsertFileState: Database.Statement;
    deleteFileState: Database.Statement;
    deleteMessageIndex: Database.Statement;
    insertMessageIndexRow: Database.Statement;
    getMessageIndexWindow: Database.Statement;
    getIndexedMessageCount: Database.Statement;
  };

  private migrationsDir?: string;
  readonly searchIndex: SearchIndex;

  // When true, ingestion drops conversations whose JSONL `entrypoint` belongs
  // to `agentEntrypoints`. See isAgentConversation.ts.
  private filterAgentConversations = false;
  private agentEntrypoints: ReadonlySet<string> = DEFAULT_AGENT_ENTRYPOINTS;
  private onAgentFileDetected?: (filePath: string) => void;
  private onSubagentRow?: (parentId: string) => void;

  private constructor(
    db: Database.Database,
    tailSize: number,
    migrationsDir?: string,
    options?: ConversationCacheOptions,
  ) {
    this.migrationsDir = migrationsDir;
    this.db = db;
    this.tailSize = tailSize;
    this.includeSubagentSessions = options?.includeSubagentSessions ?? false;
    this.filterAgentConversations = options?.filterAgentConversations ?? false;
    this.agentEntrypoints = options?.agentEntrypoints ?? DEFAULT_AGENT_ENTRYPOINTS;
    this.onAgentFileDetected = options?.onAgentFileDetected;
    this.onSubagentRow = options?.onSubagentRow;
    db.exec(SCHEMA);
    runSqliteMigrations(db, this.migrationsDir);
    this.searchIndex = new SearchIndex(
      db,
      (filePath) => this.isAgentFileFiltered(filePath),
      this.migrationsDir,
    );
    this.backfillProjectRoots();
    this.fileAliases = db.prepare(
      "SELECT id FROM conversation_meta WHERE file_path = ? AND id != ?",
    );
    this.classifyFull = db.prepare(
      `UPDATE conversation_meta SET has_messages = ?, is_subagent = ?, parent_conversation_id = ? WHERE id = ?`,
    );
    this.classifyAppend = db.prepare(`UPDATE conversation_meta SET
      has_messages = CASE WHEN ? = 1 THEN 1 ELSE has_messages END,
      is_subagent = ?, parent_conversation_id = ?, provider = ? WHERE id = ?`);
    // Exactly the columns listConversations' row mapper reads. `SELECT *` also
    // pulled scanner_meta_json, which averages 5.7 KB per row — 3.5 MB of the
    // 4.5 MB this table occupies — and is never read on this path: roughly
    // 285 KB marshalled into V8 strings and discarded per 50-row page.
    // Measured on a 22 MB cache: 0.38 ms with it, 0.03 ms without.
    //
    // getFullById deliberately keeps `SELECT *`: it is a single row by primary
    // key and its callers want every column.
    const LIST_COLUMNS =
      "id, file_path, project_id, project_path, project_root, worktree_path, project_name, title, model, account, branch, message_count, last_activity, first_message, last_message, preview, source, provider, has_messages, is_subagent, parent_conversation_id, is_imported_from_claude, is_imported_from_codex, is_imported_from_cursor, team_name";
    const visible = "has_messages IS NOT 0 AND deleted_at IS NULL AND is_subagent IS NOT 1";
    this.stmts = {
      getById: db.prepare("SELECT id FROM conversation_meta WHERE id = ?"),
      getFullById: db.prepare("SELECT * FROM conversation_meta WHERE id = ?"),
      updateMeta: db.prepare(
        "UPDATE conversation_meta SET message_count = message_count + 1, last_activity = ?, last_message = ?, updated_at = ? WHERE id = ?",
      ),
      // Batch equivalent of updateMeta: bumps message_count by N in one write
      // (used by updateFromLines so a burst of appended lines is one UPDATE).
      // last_activity/last_message only move FORWARD: a batch whose newest line
      // predates the stored last_activity (interleaved writers appending an older
      // line) must not drag the metadata backward. message_count and updated_at
      // still advance — a real message was appended and the row did change.
      updateMetaBatch: db.prepare(
        `UPDATE conversation_meta SET
           message_count = message_count + @inc,
           last_activity = CASE WHEN @last_activity > IFNULL(last_activity, -1)
                                THEN @last_activity ELSE last_activity END,
           last_message  = CASE WHEN @last_activity > IFNULL(last_activity, -1)
                                THEN @last_message ELSE last_message END,
           updated_at    = @updated_at
         WHERE id = @id`,
      ),
      insertSkeleton: db.prepare(
        "INSERT OR IGNORE INTO conversation_meta (id, file_path, message_count, updated_at) VALUES (?, ?, 1, ?)",
      ),
      // Fills project_path / project_name / title on a row whose columns are
      // still NULL. Never overwrites scanner-populated values — the scanner's
      // upsertFromScannerMeta remains authoritative for those columns.
      backfillSkeletonProject: db.prepare(
        `UPDATE conversation_meta
         SET project_path = COALESCE(project_path, @project_path),
             project_name = COALESCE(project_name, @project_name),
             title        = COALESCE(title,        @title),
             project_root  = COALESCE(project_root,  @project_root),
             worktree_path = COALESCE(worktree_path, @worktree_path)
         WHERE id = @id
           AND (project_path IS NULL OR project_name IS NULL OR title IS NULL
                OR (project_root IS NULL AND @project_root IS NOT NULL))`,
      ),
      upsertFull: db.prepare(`
        INSERT INTO conversation_meta
          (id, file_path, project_path, project_root, worktree_path, project_name, title, model, account, branch,
           message_count, last_activity, first_message, last_message, preview, updated_at,
           mtime_ms, file_size, provider, scanner_meta_json,
           is_imported_from_claude, is_imported_from_codex, is_imported_from_cursor, team_name, slug, title_user, title_tool, last_prompt)
        VALUES
          (@id, @file_path, @project_path, @project_root, @worktree_path, @project_name, @title, @model, @account, @branch,
           @message_count, @last_activity, @first_message, @last_message, @preview, @updated_at,
           @mtime_ms, @file_size, @provider, @scanner_meta_json,
           @is_imported_from_claude, @is_imported_from_codex, @is_imported_from_cursor, @team_name, @slug, @title_user, @title_tool, @last_prompt)
        ON CONFLICT(id) DO UPDATE SET
          file_path     = excluded.file_path,
          project_path  = excluded.project_path,
          -- Never cleared: a deleted worktree cannot be re-resolved, and keeps its group.
          project_root  = COALESCE(excluded.project_root,  conversation_meta.project_root),
          worktree_path = COALESCE(excluded.worktree_path, conversation_meta.worktree_path),
          project_name  = excluded.project_name,
          title         = excluded.title,
          model         = excluded.model,
          account       = excluded.account,
          branch        = excluded.branch,
          -- message_count is incremented by live tailing but recounted from
          -- scratch by a scanner rescan; a stale rescan must not carry a live
          -- session's count backwards, so take the max instead of overwriting.
          message_count = MAX(conversation_meta.message_count, excluded.message_count),
          last_activity = excluded.last_activity,
          first_message = excluded.first_message,
          last_message  = excluded.last_message,
          preview       = excluded.preview,
          updated_at    = excluded.updated_at,
          mtime_ms      = excluded.mtime_ms,
          file_size     = excluded.file_size,
          provider      = excluded.provider,
          scanner_meta_json = excluded.scanner_meta_json,
          is_imported_from_claude = excluded.is_imported_from_claude,
          is_imported_from_codex = excluded.is_imported_from_codex,
          is_imported_from_cursor = excluded.is_imported_from_cursor,
          team_name = excluded.team_name,
          slug = excluded.slug,
          title_user = excluded.title_user,
          title_tool = excluded.title_tool,
          last_prompt = excluded.last_prompt
        WHERE conversation_meta.updated_at < excluded.updated_at
      `),
      getTail: db.prepare("SELECT * FROM conversation_tail WHERE conversation_id = ?"),
      hasTail: db.prepare("SELECT 1 FROM conversation_tail WHERE conversation_id = ? LIMIT 1"),
      upsertTail: db.prepare(`
        INSERT INTO conversation_tail (conversation_id, messages_json, tail_size, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(conversation_id) DO UPDATE SET
          messages_json = excluded.messages_json,
          tail_size     = excluded.tail_size,
          updated_at    = excluded.updated_at
        WHERE conversation_tail.updated_at < excluded.updated_at
      `),
      list: db.prepare(
        `SELECT ${LIST_COLUMNS} FROM conversation_meta WHERE ${visible} ORDER BY last_activity DESC LIMIT ? OFFSET ?`,
      ),
      count: db.prepare(`SELECT COUNT(*) as n FROM conversation_meta WHERE ${visible}`),
      listByProject: db.prepare(
        `SELECT ${LIST_COLUMNS} FROM conversation_meta WHERE ${visible} AND project_path = ? ORDER BY last_activity DESC LIMIT ? OFFSET ?`,
      ),
      countByProject: db.prepare(
        `SELECT COUNT(*) as n FROM conversation_meta WHERE ${visible} AND project_path = ?`,
      ),
      listByProvider: db.prepare(
        `SELECT ${LIST_COLUMNS} FROM conversation_meta WHERE ${visible} AND provider = ? ORDER BY last_activity DESC LIMIT ? OFFSET ?`,
      ),
      countByProvider: db.prepare(
        `SELECT COUNT(*) as n FROM conversation_meta WHERE ${visible} AND provider = ?`,
      ),
      deleteById: db.prepare("DELETE FROM conversation_meta WHERE id = ?"),
      // Only sets it the first time — a repeat call is a no-op (`changes`
      // reports 0), not a second, later timestamp.
      softDeleteById: db.prepare(
        "UPDATE conversation_meta SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL",
      ),
      deleteTailById: db.prepare("DELETE FROM conversation_tail WHERE conversation_id = ?"),
      deleteAll: db.prepare("DELETE FROM conversation_meta"),
      deleteTailAll: db.prepare("DELETE FROM conversation_tail"),
      getIdByFilePath: db.prepare("SELECT id FROM conversation_meta WHERE file_path = ?"),
      getProviderByFilePath: db.prepare(
        "SELECT provider FROM conversation_meta WHERE file_path = ?",
      ),
      allFilePaths: db.prepare("SELECT id, file_path FROM conversation_meta"),
      allFilePathsWithTitle: db.prepare("SELECT id, file_path, title FROM conversation_meta"),
      countAllRows: db.prepare("SELECT COUNT(*) AS n FROM conversation_meta"),
      allFileStats: db.prepare(
        "SELECT file_path, mtime_ms, file_size FROM conversation_meta WHERE mtime_ms IS NOT NULL AND file_size IS NOT NULL",
      ),
      fileStat: db.prepare(
        "SELECT mtime_ms, file_size FROM conversation_meta WHERE file_path = ? AND mtime_ms IS NOT NULL AND file_size IS NOT NULL LIMIT 1",
      ),
      allScannerStatCacheRows: db.prepare(
        "SELECT file_path, mtime_ms, file_size, scanner_meta_json FROM conversation_meta WHERE mtime_ms IS NOT NULL AND file_size IS NOT NULL AND scanner_meta_json IS NOT NULL",
      ),
      updateScannerCache: db.prepare(
        "UPDATE conversation_meta SET mtime_ms = ?, file_size = ?, scanner_meta_json = ? WHERE id = ?",
      ),
      getFileMetadata: db.prepare(
        "SELECT mtime_ms, file_size, is_agent, agent_entrypoints_key FROM conversation_file_metadata WHERE file_path = ?",
      ),
      upsertFileMetadata: db.prepare(`
        INSERT INTO conversation_file_metadata
          (file_path, mtime_ms, file_size, is_agent, agent_entrypoints_key, updated_at)
        VALUES
          (@file_path, @mtime_ms, @file_size, @is_agent, @agent_entrypoints_key, @updated_at)
        ON CONFLICT(file_path) DO UPDATE SET
          mtime_ms = excluded.mtime_ms,
          file_size = excluded.file_size,
          is_agent = excluded.is_agent,
          agent_entrypoints_key = excluded.agent_entrypoints_key,
          updated_at = excluded.updated_at
      `),
      upsertSessionName: db.prepare(`
        INSERT INTO session_names (session_id, name, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET
          name       = excluded.name,
          updated_at = excluded.updated_at
        WHERE session_names.updated_at < excluded.updated_at
      `),
      getSessionName: db.prepare("SELECT name FROM session_names WHERE session_id = ?"),
      listSessionNames: db.prepare("SELECT session_id, name FROM session_names"),
      setConversationProjectId: db.prepare(
        "UPDATE conversation_meta SET project_id = ? WHERE id = ?",
      ),
      markAsStreamer: db.prepare("UPDATE conversation_meta SET source = 'streamer' WHERE id = ?"),
      getLatestConversation: db.prepare(
        `SELECT id, last_activity FROM conversation_meta WHERE ${visible} AND last_activity IS NOT NULL ORDER BY last_activity DESC, id DESC LIMIT 1`,
      ),
      listConversationsForProjectBackfill: db.prepare(
        "SELECT id, project_path, project_id, last_activity FROM conversation_meta WHERE project_path IS NOT NULL",
      ),
      hasOrphanProjectId: db.prepare(
        "SELECT 1 FROM conversation_meta WHERE project_id IS NULL AND project_path IS NOT NULL AND project_path != '' LIMIT 1",
      ),
      popularProjects: db.prepare(
        `SELECT project_path, project_name, COUNT(*) as cnt
         FROM conversation_meta
         WHERE ${visible} AND project_path IS NOT NULL
         GROUP BY project_path
         ORDER BY cnt DESC
         LIMIT ?`,
      ),
      // Same table, same rows and same NULL filter /api/conversations lists
      // from, so a group's count/last-activity can never disagree with the
      // page it opens. Bare project_name is the one from the MAX(last_activity)
      // row (SQLite's documented min/max-aggregate bare-column rule).
      projectSummaries: db.prepare(
        `SELECT COALESCE(project_root, project_path) AS grp, project_path, project_name,
                COUNT(*) as cnt, MAX(last_activity) as latest,
                json_group_array(DISTINCT worktree_path) FILTER (WHERE worktree_path IS NOT NULL) AS worktrees
         FROM conversation_meta
         WHERE ${visible} AND project_path IS NOT NULL
         GROUP BY grp
         ORDER BY latest DESC, grp ASC
         LIMIT ? OFFSET ?`,
      ),
      projectSummaryCount: db.prepare(
        `SELECT COUNT(DISTINCT COALESCE(project_root, project_path)) as n FROM conversation_meta WHERE ${visible} AND project_path IS NOT NULL`,
      ),
      getFileState: db.prepare("SELECT * FROM conversation_file_state WHERE path = ?"),
      upsertFileState: db.prepare(
        `INSERT INTO conversation_file_state
           (path, identity, size, mtime_ms, byte_offset, last_message_index)
         VALUES (@path, @identity, @size, @mtime_ms, @byte_offset, @last_message_index)
         ON CONFLICT(path) DO UPDATE SET
           identity           = excluded.identity,
           size               = excluded.size,
           mtime_ms           = excluded.mtime_ms,
           byte_offset        = excluded.byte_offset,
           last_message_index = excluded.last_message_index`,
      ),
      deleteFileState: db.prepare("DELETE FROM conversation_file_state WHERE path = ?"),
      deleteMessageIndex: db.prepare(
        "DELETE FROM conversation_message_index WHERE conversation_id = ?",
      ),
      insertMessageIndexRow: db.prepare(
        `INSERT INTO conversation_message_index
           (conversation_id, message_index, byte_offset, byte_length, uuid, role, ts)
         VALUES (@conversation_id, @message_index, @byte_offset, @byte_length, @uuid, @role, @ts)
         ON CONFLICT(conversation_id, message_index) DO UPDATE SET
           byte_offset = excluded.byte_offset,
           byte_length = excluded.byte_length,
           uuid        = excluded.uuid,
           role        = excluded.role,
           ts          = excluded.ts`,
      ),
      getMessageIndexWindow: db.prepare(
        `SELECT message_index, byte_offset, byte_length, uuid, role, ts
         FROM conversation_message_index
         WHERE conversation_id = ? AND message_index >= ? AND message_index < ?
         ORDER BY message_index ASC`,
      ),
      getIndexedMessageCount: db.prepare(
        "SELECT COUNT(*) as cnt FROM conversation_message_index WHERE conversation_id = ?",
      ),
    };
    // Name every statement above after its key, so a slow-query line says
    // `getMessageIndexWindow` and not `select:conversation_message_index`.
    labelStatements(this.stmts);
  }

  /**
   * Expose the underlying handle so projects/cache_metadata repositories can
   * share the same connection. Internal API; not part of the public surface.
   */
  getDatabase(): Database.Database {
    return this.db;
  }

  // ── Offset index (design 1b) ────────────────────────────────────────────
  // conversation_file_state + conversation_message_index back the windowed
  // detail read path (SQL window select + pread of byte ranges). All methods
  // are thin wrappers over the prepared statements above.

  getFileState(path: string): FileStateRow | null {
    return (this.stmts.getFileState.get(path) as FileStateRow | undefined) ?? null;
  }

  upsertFileState(row: FileStateRow): void {
    this.stmts.upsertFileState.run(row);
  }

  /** Drop a file's index rows + file_state (truncation / identity change). */
  deleteFileIndex(path: string, conversationId: string): void {
    const tx = this.db.transaction(() => {
      this.stmts.deleteMessageIndex.run(conversationId);
      this.stmts.deleteFileState.run(path);
    });
    tx();
    this.indexParseState.delete(path);
  }

  /** Append/replace index rows in one transaction. */
  appendMessageIndexRows(rows: MessageIndexRow[]): void {
    const tx = this.db.transaction((batch: MessageIndexRow[]) => {
      for (const r of batch) this.stmts.insertMessageIndexRow.run(r);
    });
    tx(rows);
  }

  /** Rows for message_index in [fromIndex, toIndex), ordered ascending. */
  getMessageIndexWindow(
    conversationId: string,
    fromIndex: number,
    toIndex: number,
  ): MessageIndexRow[] {
    return this.stmts.getMessageIndexWindow.all(
      conversationId,
      fromIndex,
      toIndex,
    ) as MessageIndexRow[];
  }

  getIndexedMessageCount(conversationId: string): number {
    return (this.stmts.getIndexedMessageCount.get(conversationId) as { cnt: number }).cnt;
  }

  /**
   * Conversation id for a JSONL path — the filename stem (matches the pseudo-id
   * updateFromLine derives and the uuid the detail read path resolves). The
   * offset index keys on this so the window select and the cursor agree.
   */
  static conversationIdForFile(filePath: string): string {
    const parts = filePath.split(/[/\\]/);
    const name = parts.pop() ?? filePath;
    // Copilot names every session file `events.jsonl`; the session id is its
    // directory. Keyed by file name, every Copilot session would share one id.
    if (name === "events.jsonl" && parts.length > 0) return parts[parts.length - 1];
    return name.replace(/\.jsonl$/, "");
  }

  /**
   * The line reducer for `filePath`, or null when the file must not be indexed.
   *
   * Returning the parser and the eligibility together is deliberate: indexing a
   * file with the wrong provider's reducer does not fail, it indexes ZERO
   * messages and then serves empty windows for a real conversation — the
   * silent-wrong-data bug hotfixed after 1.28.0. Making the caller ask for a
   * parser rather than a boolean removes the arrangement where those two facts
   * can disagree.
   *
   * Claude's reducer is stateful (`extractToolResultBlocks` resolves a
   * tool_result's type from `pendingToolUses`), so its parser closes over one
   * `JsonlParseState` per call site. Codex's is stateless — every discriminator
   * lives on the single line — so it needs none, and a Codex window needs no
   * lookback to be correct.
   *
   * Resolve by file_path, NOT by conversationIdForFile: codex rollout files are
   * named rollout-<ts>-<uuid>.jsonl, so the filename stem is not the meta row's
   * id and an id lookup silently misses. A file with no meta row at all is NOT
   * indexable — provider unknown means indexing is unsafe; a later request
   * backfills once the meta row exists.
   * file_path is stored canonicalized (forward slashes), so the lookup key must
   * be canonicalized too. Passing a native Windows path here matches no row,
   * which reads as "not indexable" and silently disables the offset index for
   * every conversation.
   */
  private lineParserFor(
    filePath: string,
    resumeState?: JsonlParseState,
  ): {
    parse: (text: string, index: number) => ConversationMessage | null;
    state: JsonlParseState | null;
  } | null {
    const row = this.stmts.getProviderByFilePath.get(canonicalizeFilePath(filePath)) as
      | { provider: string | null }
      | undefined;
    if (!row) return null;
    // A newly discovered Cursor transcript is first tailed before the
    // classifier updates conversation_meta.provider. Match the classifier's
    // path rule here so that the first append cannot consume Cursor lines with
    // Claude's reducer and advance the offset past them.
    const provider = isGrokHistoryPath(filePath)
      ? GROK_BUILD_PROVIDER
      : (row.provider == null || row.provider === CLAUDE_CODE_PROVIDER) &&
          /[/\\]agent-transcripts[/\\]/.test(filePath)
        ? CURSOR_PROVIDER
        : (row.provider ?? CLAUDE_CODE_PROVIDER);
    if (provider === CODEX_CLI_PROVIDER) {
      // The scanner's line parser is deliberately unfiltered — it is stateless, so
      // it cannot know whether a line is the LEADING turn, which is the bound its
      // own message counter applies. The index numbers messages itself, so the
      // bound belongs here. Without it the index counts Codex's AGENTS.md /
      // sandbox preamble that the detail handler drops, and the two end up
      // numbering the same file differently — which is what #824 had to gate
      // around.
      //
      // `index` is the message_index this line would receive, passed by both
      // writers from persisted state (runBackfill's counter, extendMessageIndex's
      // last_message_index + 1), so it stays correct when an append resumes
      // mid-file. A closure counter would reset on resume and silently unbound
      // the filter.
      return {
        parse: parseCodexMessageAt,
        state: null,
      };
    }
    if (provider === CURSOR_PROVIDER) {
      return {
        parse: (text, index) => parseCursorJsonlLine(text, index),
        state: null,
      };
    }
    // Copilot has no injected preamble, so like Claude it ignores `index`.
    if (provider === COPILOT_PROVIDER) {
      return { parse: (text) => parseCopilotJsonlLine(text), state: null };
    }
    if (provider === GROK_BUILD_PROVIDER) {
      return {
        parse: (text, index) => parseGrokJsonlLine(text, index),
        state: null,
      };
    }
    if (provider !== CLAUDE_CODE_PROVIDER) return null;
    // `state` is returned so the incremental writer can persist it per file:
    // a later append must continue this reducer, not restart it.
    const state = resumeState ?? createJsonlParseState();
    // Claude has no injected-context filter, so it ignores `index`: its raw and
    // served spaces have always been the same one.
    return { parse: (text) => parseJsonlLine(text, state), state };
  }

  /**
   * Incremental offset-index writer: extend the index for a burst of appended
   * lines (one watcher read) using their byte spans. Each line is classified
   * with the scanner's parseJsonlLine (a running per-file reducer state), so the
   * message ordering can never drift from the scanner's. Message lines get an
   * index row at the next message_index; non-message lines (summary/sidecar)
   * get no row but still advance byte_offset. file_state is updated to the end
   * of the last consumed span.
   *
   * Requires an up-to-date `stat` (identity/size/mtime) for the file so the read
   * path can detect truncation/replacement.
   *
   * `readFrom` is the absolute byte offset the watcher read started at, and
   * `endOffset` is where it ended (readFrom + consumed, i.e. the watcher's new
   * entry.offset). CONTIGUITY GUARD: the read must begin exactly where the index
   * left off (`readFrom === existing.byte_offset`, or 0 with no state). Three
   * disagreements are reconciled here rather than declined, because the caller
   * answers a decline with a full rebuild from byte 0 (25 of them in 15 minutes
   * on one machine, 14.8 s for an 84 MB file):
   * - a backfill is walking the file: it reads to EOF and indexes these lines
   *   itself, so write nothing (a decline would delete the rows it has written);
   * - the read starts before the index's end (a backfill read further than the
   *   watcher): skip the spans already indexed;
   * - the read starts after it by at most INLINE_GAP_MAX_BYTES: read the skipped
   *   bytes from disk and index them first.
   * Anything else (a larger gap, or offsets that are not on a line boundary)
   * still writes nothing and returns null so the caller drops the index and
   * backfills. Already-indexed and in-flight lines get a null seq.
   *
   * On success returns the message_index assigned to each input span (null for a
   * non-message line) so the caller can stamp WS `seq`. Empty array when spans
   * is empty. `endOffset` is stored verbatim as byte_offset so the watcher's
   * offset and file_state.byte_offset are the same number by construction.
   */
  extendMessageIndex(
    filePath: string,
    spans: LineSpan[],
    stat: Stats,
    readFrom: number,
    endOffset: number,
  ): (number | null)[] | null {
    // Non-indexable provider: write nothing, but return all-null seqs (not
    // null) — a null return means "decline" and would send the caller into an
    // endless drop-and-backfill loop for a file that can never be indexed.
    const parser = this.lineParserFor(filePath, this.indexParseState.get(filePath));
    if (!parser) return spans.map(() => null);

    if (this.backfillInFlight.has(filePath)) return spans.map(() => null);

    const existing = this.getFileState(filePath);
    const expectedStart = existing?.byte_offset ?? 0;
    if (readFrom < expectedStart) {
      if (endOffset <= expectedStart) return spans.map(() => null);
      const skip = spans.findIndex((s) => s.byteOffset >= expectedStart);
      if (skip < 0 || spans[skip].byteOffset !== expectedStart) return null;
      const rest = this.extendMessageIndex(
        filePath,
        spans.slice(skip),
        stat,
        expectedStart,
        endOffset,
      );
      return rest === null ? null : [...spans.slice(0, skip).map(() => null), ...rest];
    }
    if (readFrom > expectedStart) {
      const gapBytes = readFrom - expectedStart;
      if (gapBytes > INLINE_GAP_MAX_BYTES) return null;
      const buf = Buffer.alloc(gapBytes);
      const fd = openSync(filePath, "r");
      try {
        if (readSync(fd, buf, 0, gapBytes, expectedStart) !== gapBytes) return null;
      } finally {
        closeSync(fd);
      }
      const gap = splitCompleteLines(buf, expectedStart);
      if (gap.consumed !== gapBytes) return null;
      const all = this.extendMessageIndex(
        filePath,
        [...gap.spans, ...spans],
        stat,
        expectedStart,
        endOffset,
      );
      return all === null ? null : all.slice(gap.spans.length);
    }

    if (spans.length === 0) return [];
    const convId = ConversationCache.conversationIdForFile(filePath);

    // Persist only once this call is going to consume the spans: a decline
    // above must not leave a fresh reducer behind for the next read to resume
    // from. Claude's reducer carries across watcher reads; Codex has no state
    // to carry, and stores none.
    if (parser.state) this.indexParseState.set(filePath, parser.state);

    let nextIndex = existing ? existing.last_message_index + 1 : 0;
    const rows: MessageIndexRow[] = [];
    const seqs: (number | null)[] = [];

    for (const span of spans) {
      const msg = parser.parse(span.text, nextIndex);
      if (!msg) {
        seqs.push(null); // summary/sidecar/malformed → no index row, no seq
        continue;
      }
      rows.push({
        conversation_id: convId,
        message_index: nextIndex,
        byte_offset: span.byteOffset,
        byte_length: span.byteLength,
        uuid: msg.uuid ?? null,
        role: msg.role ?? null,
        ts: msg.timestamp ? Date.parse(msg.timestamp) || null : null,
      });
      seqs.push(nextIndex);
      nextIndex++;
    }

    const tx = this.db.transaction(() => {
      for (const r of rows) this.stmts.insertMessageIndexRow.run(r);
      this.stmts.upsertFileState.run({
        path: filePath,
        identity: fileIdentity(stat),
        size: stat.size,
        mtime_ms: Math.round(stat.mtimeMs),
        // Store the watcher's end offset verbatim — same number as entry.offset,
        // so the next read's contiguity check compares like-for-like (never
        // false-positive on a read that ended in trailing empty lines).
        byte_offset: endOffset,
        last_message_index: nextIndex - 1,
      });
    });
    tx();
    return seqs;
  }

  clearIndexParseState(filePath: string): void {
    this.indexParseState.delete(filePath);
  }

  /**
   * On-demand full backfill of the offset index for a file with no/stale
   * file_state (cold conversation, or after a truncation/replacement). Rebuilds
   * from byte 0: drops any existing rows, walks the whole file in chunks with a
   * running parse state, yields to the event loop every ~1000 lines so a large
   * file never blocks, and writes index rows + file_state.
   *
   * Single-flighted per path: concurrent callers await the same walk. The
   * triggering detail request is served by the scanner fallback while this runs.
   */
  backfillIndex(filePath: string, trigger?: string): Promise<void> {
    const inFlight = this.backfillInFlight.get(filePath);
    if (inFlight) return inFlight;
    const walk = this.runBackfill(filePath, trigger).finally(() => {
      this.backfillInFlight.delete(filePath);
    });
    this.backfillInFlight.set(filePath, walk);
    return walk;
  }

  private async runBackfill(filePath: string, trigger?: string): Promise<void> {
    const startedAt = performance.now();
    const convId = ConversationCache.conversationIdForFile(filePath);
    // Reset any partial/stale state before rebuilding from scratch. For a
    // non-indexable (non-claude) file the purge IS the whole job — it also
    // heals a poisoned row left by a pre-hotfix backfill — so return before
    // walking the file.
    this.deleteFileIndex(filePath, convId);
    this.indexParseState.delete(filePath);
    const parser = this.lineParserFor(filePath);
    if (!parser) return;

    const CHUNK = 256 * 1024;
    const YIELD_EVERY = 1000;
    const fh = await openAsync(filePath, "r");
    let fileOffset = 0; // absolute byte offset of `carry`'s first byte
    let carry = Buffer.alloc(0); // bytes after the last "\n" of the previous chunk
    let nextIndex = 0;
    let linesSinceYield = 0;
    let lastConsumedEnd = 0; // absolute byte offset just past the last full line
    let stat: Stats;

    try {
      stat = await fh.stat();
      const buf = Buffer.alloc(CHUNK);
      for (;;) {
        const { bytesRead } = await fh.read(buf, 0, CHUNK, null);
        if (bytesRead === 0) break;
        const combined =
          carry.length > 0
            ? Buffer.concat([carry, buf.subarray(0, bytesRead)])
            : buf.subarray(0, bytesRead);
        const { spans, consumed } = splitCompleteLines(combined, fileOffset);

        const rows: MessageIndexRow[] = [];
        for (const span of spans) {
          const msg = parser.parse(span.text, nextIndex);
          linesSinceYield++;
          if (msg) {
            rows.push({
              conversation_id: convId,
              message_index: nextIndex,
              byte_offset: span.byteOffset,
              byte_length: span.byteLength,
              uuid: msg.uuid ?? null,
              role: msg.role ?? null,
              ts: msg.timestamp ? Date.parse(msg.timestamp) || null : null,
            });
            nextIndex++;
          }
          if (linesSinceYield >= YIELD_EVERY) {
            linesSinceYield = 0;
            await yieldToEventLoop();
          }
        }
        if (rows.length > 0) this.appendMessageIndexRows(rows);

        lastConsumedEnd = fileOffset + consumed;
        // Keep the unconsumed remainder (a torn line at the chunk boundary).
        // Copy it — `combined` may be a view into the reused read buffer, which
        // the next fh.read overwrites.
        carry = Buffer.from(combined.subarray(consumed));
        fileOffset += consumed;
      }
    } finally {
      await fh.close();
    }

    this.upsertFileState({
      path: filePath,
      identity: fileIdentity(stat),
      size: stat.size,
      mtime_ms: Math.round(stat.mtimeMs),
      byte_offset: lastConsumedEnd,
      last_message_index: nextIndex - 1,
    });
    // Seed the incremental writer's state so subsequent appends continue the
    // same reducer instead of re-parsing from scratch. Codex carries no state.
    if (parser.state) this.indexParseState.set(filePath, parser.state);
    // The cold path's only success signal. Until now just `backfill_failed`
    // was logged, so a full-file re-parse — the difference between a 20 ms
    // detail fetch and a multi-second one — left no trace when it worked.
    const ms = Math.round(performance.now() - startedAt);
    cacheLog.info(
      `[cache] offset-index backfilled ${convId} ${ms}ms`,
      {
        event: "offset_index.backfill_ok",
        conversationId: convId,
        trigger,
        ms,
        rows: nextIndex,
        bytes: stat.size,
      },
      "pino",
    );
  }

  /**
   * Windowed detail read straight from the offset index — the hot path.
   * Returns the parsed messages for message_index in [fromIndex, toIndex) plus
   * the total indexed count, or null when the index can't serve this file (no
   * file_state, identity/size mismatch = truncation/replacement, or cold index)
   * so the caller falls back to the scanner and enqueues a backfill.
   *
   * On a match it SQL-selects the window's byte ranges and preads exactly those
   * ranges from the JSONL (never the whole file), parsing only the sliced lines.
   * Returns messages in the same ConversationMessage shape parseJsonlLine
   * produces during a scan, so the payload is identical to the scanner path.
   */
  readMessageWindow(
    filePath: string,
    fromIndex: number,
    toIndex: number,
  ): { messages: ConversationMessage[]; total: number; fromIndex: number } | null {
    const fileState = this.getFileState(filePath);
    if (!fileState) return null;

    let stat: Stats;
    try {
      stat = statSync(filePath);
    } catch {
      return null;
    }
    // The index is authoritative only up to byte_offset. Decline unless it
    // covers the whole file exactly:
    //  - identity changed  → file replaced;
    //  - size < byte_offset → truncated;
    //  - size > byte_offset → the file grew past the index (untailed messages
    //    at the tail, e.g. an append with no live watcher extending the index).
    // Serving a slice in that last case silently drops the appended messages —
    // the exact live-append bug this feature exists to fix. In every mismatch
    // the caller drops the index + backfills and falls back to the scanner.
    if (fileIdentity(stat) !== fileState.identity || stat.size !== fileState.byte_offset) {
      return null;
    }
    // A file_state that covered the file but indexed no messages is a poisoned
    // row (pre-hotfix backfill of a file the reducer could not read) — serving
    // it would render a real conversation empty. Resolving the parser here is
    // the same belt-and-braces the old `isIndexableFile` call was: a provider
    // with no reducer declines outright, even if a poisoned row carries a
    // nonzero count. The decline routes the caller to backfill, which purges
    // the row.
    const parser = this.lineParserFor(filePath);
    if (fileState.last_message_index < 0 || !parser) {
      return null;
    }

    const total = fileState.last_message_index + 1;
    const from = Math.max(0, fromIndex);
    const to = Math.min(toIndex, total);
    if (to <= from) return { messages: [], total, fromIndex: from };

    // Read a short prefix before the window purely to build parse state, then
    // drop it. Claude's `parseJsonlLine` IS state-dependent:
    // `extractToolResultBlocks` resolves a tool_result's type from
    // `pendingToolUses`, so a window that
    // opens between a tool_use and its tool_result serves the result as
    // "generic" — a Bash card rendering with the default icon and label.
    // Measured at 0.37% of tool_results at the default msg_limit of 80, which
    // is (tool_result density)/W: short-range pairs still break whenever a
    // boundary lands between the halves. Pair distance measures p50 1, max 4,
    // so 8 is slack, and the extra reads are byte-ranges out of the same index.
    // Codex's reducer is stateless — every discriminator is on the line — so a
    // Codex window needs no lookback and pays for no extra reads.
    const lookback = parser.state ? PARSE_STATE_LOOKBACK : 0;
    const rows = this.getMessageIndexWindow(
      ConversationCache.conversationIdForFile(filePath),
      Math.max(0, from - lookback),
      to,
    );
    // file_state claims messages `from..to` exist, so no rows means the index
    // lost them (`clearAll` / `dropRowsById` delete rows but not file_state):
    // serving that as an empty page rendered 1105 real conversations blank.
    // Decline so the caller falls back to the scanner and backfills.
    if (rows.length === 0) return null;

    const messages: ConversationMessage[] = [];
    const fd = openSync(filePath, "r");
    try {
      // Parse the lookback prefix into `state` and discard its messages; only
      // rows at or after `from` are served. This is what makes a windowed read
      // match a full contiguous parse for tool types, rather than the claim
      // that the per-line shape is state-independent — it is not.
      //
      // teamInfo remains the one field a window cannot reproduce: the scanner
      // applies it in a post-pass from a conversation-wide teamName -> TeamInfo
      // table, and `applyTeamInfo` is not exported to us at all. No lookback
      // fixes that; it needs the table carried per conversation. Left as a
      // known gap rather than papered over — see offset-index-read.test.ts.
      let prevEnd = rows[0].message_index === 0 ? 0 : -1;
      for (const row of rows) {
        const buf = Buffer.alloc(row.byte_length);
        readSync(fd, buf, 0, row.byte_length, row.byte_offset);
        const gap = prevEnd < 0 ? 0 : row.byte_offset - prevEnd;
        if (
          parser.state &&
          gap > 0 &&
          gap <= COMPACTION_GAP_MAX_BYTES &&
          buf.includes('"isCompactSummary":true')
        ) {
          const between = Buffer.alloc(gap);
          readSync(fd, between, 0, gap, prevEnd);
          for (const line of between.toString("utf-8").split("\n")) {
            if (line.includes('"compact_boundary"')) parser.parse(line, row.message_index);
          }
        }
        prevEnd = row.byte_offset + row.byte_length;
        // Rows already exclude anything the writer filtered, so this is the
        // post-filter index and re-applying the rule is a no-op on a current
        // index. It only bites on rows written before the filter existed —
        // which the index version forces to rebuild anyway.
        const msg = parser.parse(buf.toString("utf-8"), row.message_index);
        if (msg && row.message_index >= from) messages.push(msg);
      }
    } finally {
      closeSync(fd);
    }

    return { messages, total, fromIndex: from };
  }

  private agentEntrypointsKey(): string {
    return [...this.agentEntrypoints].sort().join(",");
  }

  private classifyAgentFile(filePath: string, mtimeMs: number, fileSize: number): boolean {
    if (this.agentEntrypoints.size === 0) return false;
    // Codex rollouts carry no `entrypoint` field, so the probe could only ever
    // read the whole file (tens of MB, synchronously) to answer false (#1108).
    if (basename(filePath).startsWith("rollout-")) return false;

    const entrypointsKey = this.agentEntrypointsKey();
    const cached = this.stmts.getFileMetadata.get(filePath) as
      | {
          mtime_ms: number;
          file_size: number;
          is_agent: number;
          agent_entrypoints_key: string;
        }
      | undefined;
    if (
      cached &&
      cached.mtime_ms === mtimeMs &&
      cached.file_size === fileSize &&
      cached.agent_entrypoints_key === entrypointsKey
    ) {
      return cached.is_agent === 1;
    }

    const isAgent = isAgentFile(filePath, this.agentEntrypoints);
    this.stmts.upsertFileMetadata.run({
      file_path: filePath,
      mtime_ms: mtimeMs,
      file_size: fileSize,
      is_agent: isAgent ? 1 : 0,
      agent_entrypoints_key: entrypointsKey,
      updated_at: Date.now(),
    });
    return isAgent;
  }

  isAgentFileCached(filePath: string): boolean {
    let s: ReturnType<typeof statSync>;
    try {
      s = statSync(filePath);
    } catch {
      return false;
    }
    return this.classifyAgentFile(filePath, s.mtimeMs, s.size);
  }

  /**
   * Whether `filePath` should be hidden under the current agent-conversation
   * filter (THREADBASE_INCLUDE_AGENTS). `upsertFromScannerMeta` already skips
   * inserting these files, so a listing built from the cache never sees them —
   * but a raw-scanner-meta path (search, and the no-cache list fallback) never
   * consults the cache row at all, so it must ask this directly instead of
   * relying on `isVisible`, which treats "no row" as visible.
   */
  isAgentFileFiltered(filePath: string): boolean {
    return this.filterAgentConversations && this.isAgentFileCached(filePath);
  }

  static open(
    dbPath: string,
    tailSize = 10,
    migrationsDir?: string,
    options?: ConversationCacheOptions,
  ): ConversationCache {
    mkdirSync(dirname(dbPath), { recursive: true });
    const db = instrumentDatabase(new Database(dbPath));
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    return new ConversationCache(db, tailSize, migrationsDir, options);
  }

  close(): void {
    this.searchIndex.close();
    this.db.close();
  }

  getPopularProjects(limit: number): Array<{ path: string; name: string; sessionCount: number }> {
    const rows = this.stmts.popularProjects.all(limit) as Array<{
      project_path: string;
      project_name: string | null;
      cnt: number;
    }>;
    return rows.map((r) => ({
      path: r.project_path,
      name: r.project_name ?? r.project_path.split(/[/\\]/).pop() ?? r.project_path,
      sessionCount: r.cnt,
    }));
  }

  /** Every project with at least one cached conversation, most recently active
   *  first. Paths are the raw `project_path` values, which is what
   *  /api/conversations?project= matches on exactly — so a summary row is
   *  always joinable against the page it describes. */
  listProjectSummaries(opts: { limit: number; offset: number }): {
    projects: Array<{
      path: string;
      name: string;
      conversationCount: number;
      lastActivity: string;
      /** Linked worktrees of `path` that have conversations; empty for a plain project. */
      worktreePaths: string[];
    }>;
    total: number;
  } {
    const total = (this.stmts.projectSummaryCount.get() as { n: number }).n;
    const rows =
      opts.limit === 0
        ? []
        : (this.stmts.projectSummaries.all(opts.limit, opts.offset) as Array<{
            grp: string;
            project_path: string;
            project_name: string | null;
            worktrees: string | null;
            cnt: number;
            latest: number | null;
          }>);
    return {
      total,
      projects: rows.map((r) => {
        const worktreePaths: string[] = JSON.parse(r.worktrees ?? "[]");
        return {
          path: r.grp,
          // project_name belongs to whichever row is newest, which may be a worktree's.
          name: worktreePaths.length
            ? shortProjectName(r.grp)
            : (r.project_name ?? r.grp.split(/[/\\]/).pop() ?? r.grp),
          conversationCount: r.cnt,
          lastActivity: new Date(r.latest ?? 0).toISOString(),
          worktreePaths,
        };
      }),
    };
  }

  /** Fill project_root / worktree_path on rows written before they existed. A path
   *  that cannot be resolved (deleted worktree) stays NULL and is retried next boot. */
  private backfillProjectRoots(): void {
    const paths = this.db
      .prepare(
        "SELECT DISTINCT project_path FROM conversation_meta WHERE project_root IS NULL AND project_path IS NOT NULL",
      )
      .all() as Array<{ project_path: string }>;
    const set = this.db.prepare(
      "UPDATE conversation_meta SET project_root = ?, worktree_path = ? WHERE project_path = ? AND project_root IS NULL",
    );
    this.db.transaction(() => {
      for (const { project_path } of paths) {
        const r = resolveProjectRoot(project_path);
        if (r) set.run(r.projectRoot, r.worktreePath, project_path);
      }
    })();
  }

  private ensureFileIndex(): void {
    if (this.fileIndexLoaded) return;
    const rows = this.stmts.allFilePaths.all() as Array<{ id: string; file_path: string }>;
    for (const row of rows) {
      // Key by the canonical path so a native-separator lookup (chokidar) hits
      // the same entry a forward-slash scanner row wrote (P1.a).
      this.fileIndex.set(canonicalizeFilePath(row.file_path), row.id);
    }
    this.fileIndexLoaded = true;
  }

  /** Drop the fileIndex entry that maps some path to `id` (no-op until the index is loaded). */
  private forgetFileIndexId(id: string): void {
    if (!this.fileIndexLoaded) return;
    for (const [fp, cid] of this.fileIndex) {
      if (cid === id) {
        this.fileIndex.delete(fp);
        return;
      }
    }
  }

  /** NULL stays visible until a completed parse proves emptiness. */
  isVisible(id: string): boolean {
    const meta = this.getMetaById(id);
    return (
      meta?.hasMessages !== false && (this.includeSubagentSessions || meta?.isSubagent !== true)
    );
  }

  /**
   * Every row, ignoring the visibility predicate. Cache health is a property of
   * the whole cache: `listMissingFiles` counts rows a list query never returns,
   * so a filtered denominator would divide two different corpora.
   */
  countAllRows(): number {
    return (this.stmts.countAllRows.get() as { n: number }).n;
  }

  isExcludedSubagent(id: string): boolean {
    return !this.includeSubagentSessions && this.getMetaById(id)?.isSubagent === true;
  }

  reconcileClassification(filePath: string): ConversationClassifier | null {
    try {
      const id = this.getIdByFilePath(filePath);
      const meta = id ? this.getMetaById(id) : null;
      const classification = classifyConversationFile(filePath, meta?.provider);
      if (meta) {
        if (classification.isSubagent && classification.id !== meta.id) {
          const row = this.stmts.getFullById.get(meta.id) as MetaRow;
          const original = row.scanner_meta_json ? JSON.parse(row.scanner_meta_json) : {};
          this.upsertFromScannerMeta([{ ...original, id: meta.id, sessionId: meta.id, filePath }]);
        } else {
          this.classifyFull.run(
            Number(classification.hasMessages),
            Number(classification.isSubagent),
            classification.parentConversationId,
            meta.id,
          );
          classification.id = meta.id;
          this.classifiers.delete(canonicalizeFilePath(filePath));
        }
        this.noteSubagentRow(classification);
      }
      return classification;
    } catch {
      return null;
    }
  }

  private classifyAppendedLines(filePath: string, lines: string[]): void {
    const key = canonicalizeFilePath(filePath);
    let classifier = this.classifiers.get(key);
    if (!classifier) {
      const existingId = this.getIdByFilePath(key);
      const meta = existingId ? this.getMetaById(existingId) : null;
      classifier = new ConversationClassifier(key, meta?.provider);
      if (meta) {
        classifier.id = meta.id;
        classifier.hasMessages = meta.hasMessages === true;
        classifier.isSubagent = meta.isSubagent ?? classifier.isSubagent;
        classifier.parentConversationId = meta.parentConversationId ?? null;
      }
      this.classifiers.set(key, classifier);
    }
    for (const line of lines) classifier.append(line);
    if (
      !this.getIdByFilePath(key) &&
      !classifier.hasMessages &&
      !classifier.isSubagent &&
      !lines.some((raw) => {
        try {
          const line = JSON.parse(raw);
          return (
            line &&
            (line.cwd ||
              line.slug ||
              line.type === "session_meta" ||
              line.type === "user" ||
              line.type === "assistant" ||
              line.role === "user" ||
              line.role === "assistant")
          );
        } catch {
          return false;
        }
      })
    )
      return;
    const current = classifier;
    this.db.transaction(() => {
      this.removeFileAliases(key, current.id);
      this.stmts.insertSkeleton.run(current.id, key, 0);
      this.classifyAppend.run(
        Number(current.hasMessages),
        Number(current.isSubagent),
        current.parentConversationId,
        current.provider,
        current.id,
      );
      if (this.fileIndexLoaded) this.fileIndex.set(key, current.id);
    })();
    this.noteSubagentRow(current);
  }

  private noteSubagentRow(c: { isSubagent: boolean; parentConversationId: string | null }): void {
    if (c.isSubagent && c.parentConversationId) this.onSubagentRow?.(c.parentConversationId);
  }

  /** Repair both legacy parent-keyed rows and live-tail aliases for this file only. */
  private removeFileAliases(filePath: string, id: string): void {
    const aliases = this.fileAliases.all(filePath, id) as { id: string }[];
    for (const alias of aliases) {
      this.stmts.deleteTailById.run(alias.id);
      this.stmts.deleteMessageIndex.run(alias.id);
      this.stmts.deleteById.run(alias.id);
    }
    if (aliases.length) {
      this.stmts.deleteFileState.run(filePath);
      this.clearIndexParseState(filePath);
      this.fileIndex.delete(filePath);
    }
  }

  updateFromLine(filePath: string, rawLine: string): void {
    this.ingestLines(filePath, [rawLine], true);
  }

  /**
   * Batched form of updateFromLine: applies a burst of newly-appended lines
   * (one chokidar read) in a single transaction with one message_count bump,
   * one meta write, and one tail read/write — instead of 2-4 synchronous
   * writes per line. Semantics are identical to replaying each line through
   * updateFromLine in order: the agent filter short-circuits the whole batch,
   * project context is backfilled first-wins, message_count increases by the
   * number of surviving message lines, and last_activity/last_message reflect
   * the newest message line by timestamp (a monotonic guard keeps them from
   * moving backward when an interleaved writer appends an older line — P0.3).
   * The one deliberate exception is updateFromLine, which keeps its unguarded,
   * non-transactional write (see ingestLines).
   */
  updateFromLines(filePath: string, rawLines: string[]): void {
    this.ingestLines(filePath, rawLines, false);
  }

  /**
   * The single ingest implementation behind updateFromLine (`singleLine`) and
   * updateFromLines. `singleLine` keeps the two behaviours the one-line entry
   * point had before they were merged: last_activity/last_message are set
   * unconditionally (no monotonic guard) and the writes are not wrapped in a
   * transaction.
   */
  private ingestLines(filePath: string, rawLines: string[], singleLine: boolean): void {
    this.classifyAppendedLines(filePath, rawLines);
    // Classify all lines first (outside the transaction). A single watched
    // file maps to one conversation, so we accumulate into scalars.
    let sawProjectContext = false;
    let backfillProjectPath: string | null = null;
    let backfillProjectName: string | null = null;
    let backfillTitle: string | null = null;
    let msgCount = 0;
    let lastActivityMs: number | null = null;
    let lastMessage: string | null = null;
    const newTail: CachedTailMessage[] = [];

    for (const rawLine of rawLines) {
      let line: JsonlLine;
      try {
        line = JSON.parse(rawLine);
      } catch {
        // Intentionally silent: per-line hot path; skip a torn or non-JSON line.
        continue;
      }

      // The first agent line nukes the file and aborts the whole batch —
      // matches updateFromLine's per-line return.
      if (this.filterAgentConversations && isAgentLine(line, this.agentEntrypoints)) {
        this.deleteByFilePath(filePath);
        this.onAgentFileDetected?.(filePath);
        return;
      }

      const role = line.role ?? line.type;
      const isMessage = role === "user" || role === "assistant";

      // Skip lines that carry neither a message nor project context.
      if (!isMessage && !line.cwd && !line.slug) continue;

      if (line.cwd || line.slug) {
        sawProjectContext = true;
        // First-wins per column, mirroring updateFromLine's per-line replay:
        // backfillSkeletonProject COALESCEs each column independently, so the
        // first non-null value seen for a column sticks and later lines can't
        // override it. Accumulating last-wins here would diverge from per-line
        // replay when a conversation's cwd/slug changes mid-batch.
        const lineProjectPath = line.cwd ?? null;
        const lineProjectName = lineProjectPath ? shortProjectName(lineProjectPath) : null;
        const lineTitle = line.slug ?? lineProjectName ?? null;
        backfillProjectPath ??= lineProjectPath;
        backfillProjectName ??= lineProjectName;
        backfillTitle ??= lineTitle;
      }

      if (!isMessage) continue;

      const timestamp = line.timestamp ?? new Date().toISOString();
      const activityMs = new Date(timestamp).getTime();
      if (Number.isNaN(activityMs)) continue;

      const contentBlocks = normalizeContent(line.message?.content ?? line.content);
      const text = contentBlocks.find((b) => b.type === "text")?.text?.slice(0, 200) ?? "";
      msgCount += 1;
      // last_activity/last_message track the NEWEST message by timestamp, not the
      // last line in byte order. Interleaved writers can append an older line
      // after a newer one; taking byte-order-last would move last_activity
      // backward and corrupt list ordering / staleness comparisons. The tail
      // below stays in byte order (unsorted) by design.
      if (lastActivityMs === null || activityMs > lastActivityMs) {
        lastActivityMs = activityMs;
        lastMessage = JSON.stringify({ role, timestamp, text });
      }
      newTail.push({ role, timestamp, text, content: contentBlocks });
    }

    // Nothing recordable in this batch.
    if (!sawProjectContext && msgCount === 0) return;

    this.ensureFileIndex();

    // Canonicalize so a native-separator path (chokidar) keys the same cache row
    // as the scanner's forward-slash file_path (P1.a).
    const key = canonicalizeFilePath(filePath);

    let convId = this.fileIndex.get(key);
    if (!convId) {
      const pseudoId = ConversationCache.conversationIdForFile(key);
      this.stmts.insertSkeleton.run(pseudoId, key, 0);
      this.fileIndex.set(key, pseudoId);
      convId = pseudoId;
    }
    const id = convId;

    const apply = () => {
      if (sawProjectContext) {
        this.stmts.backfillSkeletonProject.run({
          id,
          project_path: backfillProjectPath,
          ...rootColumns(backfillProjectPath),
          project_name: backfillProjectName,
          title: backfillTitle,
        });
      }

      if (msgCount === 0) return;

      const seq = ++this.tailSeq;
      const result = singleLine
        ? this.stmts.updateMeta.run(lastActivityMs, lastMessage, seq, id)
        : this.stmts.updateMetaBatch.run({
            inc: msgCount,
            last_activity: lastActivityMs,
            last_message: lastMessage,
            updated_at: seq,
            id,
          });
      if (result.changes === 0) return;

      const tailRow = this.stmts.getTail.get(id) as TailRow | undefined;
      const msgs: CachedTailMessage[] = tailRow
        ? (JSON.parse(tailRow.messages_json) as CachedTailMessage[])
        : [];
      msgs.push(...newTail);
      if (msgs.length > this.tailSize) msgs.splice(0, msgs.length - this.tailSize);

      this.stmts.upsertTail.run(id, JSON.stringify(msgs), msgs.length, seq);
    };
    if (singleLine) apply();
    else this.db.transaction(apply)();
  }

  // Returns the IDs of rows actually upserted (i.e. excluding any agent JSONLs
  // skipped by the filter). The server's warm-up loop uses this to populate
  // tails only for IDs that have a parent conversation_meta row — otherwise
  // the conversation_tail FK fires and aborts the warm-up (regression covered
  // in conversation-cache.test.ts).
  upsertFromScannerMeta(metas: ScannerMeta[]): string[] {
    const filter = this.filterAgentConversations;
    const upsertedIds: string[] = [];
    const parents = new Set<string>();
    const run = this.db.transaction((items: ScannerMeta[]) => {
      for (const m of items) {
        let classification: ConversationClassifier | null = null;
        try {
          classification = classifyConversationFile(m.filePath, m.provider);
        } catch {
          // A missing or unreadable file is not evidence of an empty history.
        }
        const id =
          classification?.isSubagent || classification?.provider === CODEX_CLI_PROVIDER
            ? classification.id
            : m.sessionId ||
              m.id
                .split("/")
                .pop()
                ?.replace(/\.jsonl$/, "") ||
              m.id;
        const lastActivityMs = m.timestamp ? new Date(m.timestamp).getTime() : null;
        // Store the canonical (forward-slash) path so live-tail / directory-event
        // lookups by native separators hit this row (P1.a). statSync keeps the
        // original path — the stat is a file-identity read, not a key.
        const canonicalPath = canonicalizeFilePath(m.filePath);
        if (classification) this.removeFileAliases(canonicalPath, id);
        let mtimeMs: number | null = null;
        let fileSize: number | null = null;
        try {
          const s = statSync(m.filePath);
          mtimeMs = s.mtimeMs;
          fileSize = s.size;
        } catch {
          // file disappeared between scan and upsert — store without stat
        }
        const seq = ++this.tailSeq;
        if (
          filter &&
          mtimeMs !== null &&
          fileSize !== null &&
          this.classifyAgentFile(m.filePath, mtimeMs, fileSize)
        ) {
          continue;
        }
        const scannerMetaJson = JSON.stringify(m);
        // A JSONL with no `cwd` line yields "" from the scanner, not
        // undefined — `?? null` doesn't catch that, so it used to persist as
        // an empty string. project_id IS NULL AND project_path IS NOT NULL
        // matches "", which becomes an orphan the backfill can never clear
        // (it refuses to overwrite a falsy-but-non-null projectPath).
        const projectPath = m.projectPath?.trim() || null;
        this.stmts.upsertFull.run({
          id,
          file_path: canonicalPath,
          project_path: projectPath,
          // The scanner resolves these from projectPath; fall back for a meta that has none.
          ...(m.projectRoot
            ? { project_root: m.projectRoot, worktree_path: m.worktreePath ?? null }
            : rootColumns(projectPath)),
          project_name: m.projectName ?? null,
          title: m.title ?? m.sessionName ?? m.projectName ?? null,
          model: m.model ?? null,
          account: m.account ?? null,
          branch: m.gitBranch ?? null,
          message_count: m.messageCount ?? 0,
          last_activity: lastActivityMs,
          first_message: m.firstMessage ? JSON.stringify(m.firstMessage) : null,
          last_message: m.lastMessage ? JSON.stringify(m.lastMessage) : null,
          preview: m.preview ?? null,
          updated_at: seq,
          mtime_ms: mtimeMs,
          file_size: fileSize,
          provider:
            canonicalizeProviderName(classification?.provider ?? m.provider) ??
            CLAUDE_CODE_PROVIDER,
          scanner_meta_json: scannerMetaJson,
          is_imported_from_claude: m.isImportedFromClaude ? 1 : 0,
          is_imported_from_codex: m.isImportedFromCodex ? 1 : 0,
          is_imported_from_cursor: m.isImportedFromCursor ? 1 : 0,
          team_name: m.teamName ?? null,
          slug: m.nameSlots?.slug ?? null,
          title_user: m.nameSlots?.userTitle ?? null,
          title_tool: m.nameSlots?.toolTitle ?? null,
          last_prompt: m.nameSlots?.lastPrompt ?? m.lastPrompt ?? null,
        });
        this.stmts.updateScannerCache.run(mtimeMs, fileSize, scannerMetaJson, id);
        if (classification) {
          this.classifyFull.run(
            Number(classification.hasMessages),
            Number(classification.isSubagent),
            classification.parentConversationId,
            id,
          );
          this.classifiers.delete(canonicalPath);
          if (classification.isSubagent && classification.parentConversationId)
            parents.add(classification.parentConversationId);
        }
        if (this.fileIndexLoaded) this.fileIndex.set(canonicalPath, id);
        upsertedIds.push(id);
      }
    });
    run(metas);
    for (const parentId of parents) this.onSubagentRow?.(parentId);
    return upsertedIds;
  }

  // Returns true if a row was deleted. Used by the prune-on-startup step and
  // by updateFromLine when a previously-cached file turns out to be an agent
  // JSONL.
  deleteByFilePath(filePath: string): boolean {
    this.classifiers.delete(canonicalizeFilePath(filePath));
    // Canonicalize so a native-separator path matches the forward-slash file_path
    // and fileIndex key (P1.a).
    const key = canonicalizeFilePath(filePath);
    const row = this.stmts.getIdByFilePath.get(key) as { id: string } | undefined;
    if (!row) return false;
    this.stmts.deleteTailById.run(row.id);
    const result = this.stmts.deleteById.run(row.id);
    this.fileIndex.delete(key);
    return result.changes > 0;
  }

  // Reads the last `tailSize` qualifying lines from a JSONL file and writes them
  // to conversation_tail. Reads backward in 8 KB chunks so memory usage is
  // bounded regardless of file size. Uses updated_at=0 so any live
  // updateFromLine() call (which uses Date.now()) always wins the upsert.
  // Returns false if the file cannot be read or the tail already exists.
  //
  // Cost per call is bounded: a line is assembled once from byte pieces (the old
  // `chunk + partial` re-copy and re-split per 8 KB step was quadratic in the
  // line length, ~7 s for one 32 MB Codex tool output), a line over
  // TAIL_MAX_LINE_BYTES is skipped (in 1 MiB reads, never decoded), and the backward walk stops after
  // TAIL_READ_BUDGET_BYTES. A tail built from lines that large is not a preview.
  populateTailFromFile(convId: string, filePath: string): boolean {
    if (this.stmts.hasTail.get(convId)) return false;

    let fileSize: number;
    let fd: number;
    try {
      fileSize = statSync(filePath).size;
      fd = openSync(filePath, "r");
    } catch {
      // Intentionally silent: documented false return; a missing file just has no tail to seed.
      return false;
    }

    const CHUNK = 8192;
    const buf = Buffer.allocUnsafe(TAIL_SKIP_CHUNK_BYTES);
    let pos = fileSize;
    let readBytes = 0;
    const lines: string[] = [];
    // Pieces of the line being assembled, nearest-to-end of file first.
    let pieces: Buffer[] = [];
    let pieceBytes = 0;
    let oversized = false;
    const addPiece = (piece: Buffer) => {
      if (oversized || piece.length === 0) return;
      pieceBytes += piece.length;
      if (pieceBytes > TAIL_MAX_LINE_BYTES) {
        oversized = true;
        pieces = [];
        return;
      }
      pieces.push(Buffer.from(piece)); // copy: `buf` is reused for the next read
    };
    const endLine = () => {
      lines.push(oversized ? "" : Buffer.concat(pieces.reverse()).toString("utf8"));
      pieces = [];
      pieceBytes = 0;
      oversized = false;
    };

    try {
      while (pos > 0 && lines.length < this.tailSize * 4 && readBytes < TAIL_READ_BUDGET_BYTES) {
        const toRead = Math.min(oversized ? TAIL_SKIP_CHUNK_BYTES : CHUNK, pos);
        pos -= toRead;
        readSync(fd, buf, 0, toRead, pos);
        readBytes += toRead;
        const chunk = buf.subarray(0, toRead);
        // Walk the newlines from the end; what precedes the first one may be
        // the tail of a line that began in an earlier chunk, so it is kept.
        let end = toRead;
        while (end > 0) {
          const nl = chunk.lastIndexOf(10, end - 1);
          if (nl === -1) break;
          addPiece(chunk.subarray(nl + 1, end));
          endLine();
          end = nl;
        }
        addPiece(chunk.subarray(0, end));
      }
      if (pieceBytes > 0 || oversized) endLine();
    } finally {
      closeSync(fd);
    }

    const msgs: CachedTailMessage[] = [];
    for (let i = 0; i < lines.length && msgs.length < this.tailSize; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      let parsed: JsonlLine;
      try {
        parsed = JSON.parse(line);
      } catch {
        // Intentionally silent: per-line hot path; skip a torn or non-JSON line.
        continue;
      }
      const role = parsed.role ?? parsed.type;
      if (!role) continue;
      const timestamp = parsed.timestamp ?? "";
      const contentBlocks = normalizeContent(parsed.message?.content ?? parsed.content);
      const text = contentBlocks.find((b) => b.type === "text")?.text?.slice(0, 200) ?? "";
      msgs.unshift({ role, timestamp, text, content: contentBlocks });
    }
    if (msgs.length === 0) return false;
    this.stmts.upsertTail.run(convId, JSON.stringify(msgs), msgs.length, 0);
    return true;
  }

  listConversations(opts: ConversationListFilters & { limit: number; offset: number }): {
    conversations: ConversationListItem[];
    total: number;
  } {
    const { limit, offset } = opts;
    const { where, params } = this.conversationListWhere(opts);
    const total = (
      this.db
        .prepare(`SELECT COUNT(*) as n FROM conversation_meta WHERE ${where}`)
        .get(...params) as {
        n: number;
      }
    ).n;
    const rows =
      limit === 0
        ? []
        : (this.db
            .prepare(
              `SELECT ${this.listColumns} FROM conversation_meta WHERE ${where} ORDER BY last_activity DESC LIMIT ? OFFSET ?`,
            )
            .all(...params, limit, offset) as MetaRow[]);

    return {
      total,
      conversations: rows.map((r) => ({
        hasMessages: r.has_messages === null ? null : r.has_messages === 1,
        isSubagent: r.is_subagent === null ? null : r.is_subagent === 1,
        parentConversationId: r.parent_conversation_id,
        id: r.id,
        filePath: r.file_path,
        projectId: r.project_id,
        projectPath: r.project_path,
        projectRoot: r.project_root,
        worktreePath: r.worktree_path,
        projectName: r.project_name,
        title: r.title,
        model: r.model,
        account: r.account,
        branch: r.branch,
        messageCount: r.message_count,
        lastActivity: r.last_activity
          ? new Date(r.last_activity).toISOString()
          : new Date(0).toISOString(),
        firstMessage: r.first_message,
        lastMessage: r.last_message,
        preview: r.preview,
        source: r.source,
        provider: canonicalizeProviderName(r.provider) ?? r.provider ?? CLAUDE_CODE_PROVIDER,
        isImportedFromClaude: r.is_imported_from_claude === 1,
        isImportedFromCodex: r.is_imported_from_codex === 1,
        isImportedFromCursor: r.is_imported_from_cursor === 1,
        teamName: r.team_name,
        // The WHERE clause below already excludes deleted rows.
        deletedAt: null,
      })),
    };
  }

  private get listColumns(): string {
    return "id, file_path, project_id, project_path, project_root, worktree_path, project_name, title, model, account, branch, message_count, last_activity, first_message, last_message, preview, source, provider, has_messages, is_subagent, parent_conversation_id, is_imported_from_claude, is_imported_from_codex, is_imported_from_cursor, team_name";
  }

  private conversationListWhere(opts: ConversationListFilters): {
    where: string;
    params: unknown[];
  } {
    const clauses = ["has_messages IS NOT 0", "deleted_at IS NULL"];
    const params: unknown[] = [];
    const include = opts.include ?? "conversations";
    if (opts.parent) {
      clauses.push("is_subagent = 1", "parent_conversation_id = ?");
      params.push(opts.parent);
    } else if (include === "conversations") clauses.push("is_subagent IS NOT 1");
    else if (include === "subagents") clauses.push("is_subagent = 1");
    if (opts.project) {
      // A project root also matches its worktrees' conversations.
      clauses.push("(project_path = ? OR project_root = ?)");
      params.push(opts.project, opts.project);
    }
    if (opts.provider) {
      const provider = canonicalizeProviderName(opts.provider) ?? opts.provider;
      if (provider === CURSOR_PROVIDER) {
        clauses.push("(provider = ? OR provider = ?)");
        params.push(CURSOR_PROVIDER, LEGACY_CURSOR_PROVIDER);
      } else {
        clauses.push("provider = ?");
        params.push(provider);
      }
    }
    if (opts.isImportedFromClaude !== undefined) {
      clauses.push("is_imported_from_claude = ?");
      params.push(opts.isImportedFromClaude ? 1 : 0);
    }
    if (opts.isImportedFromCodex !== undefined) {
      clauses.push("is_imported_from_codex = ?");
      params.push(opts.isImportedFromCodex ? 1 : 0);
    }
    if (opts.isImportedFromCursor !== undefined) {
      clauses.push("is_imported_from_cursor = ?");
      params.push(opts.isImportedFromCursor ? 1 : 0);
    }
    return { where: clauses.join(" AND "), params };
  }

  /** Returns a map of filePath → { mtimeMs, size } for all rows that have
   *  stat data stored. Used by the server to build the statCache passed to
   *  ConversationScanner.scan() so unchanged files are skipped. */
  getFileStats(): Map<string, { mtimeMs: number; size: number }> {
    const rows = this.stmts.allFileStats.all() as Array<{
      file_path: string;
      mtime_ms: number;
      file_size: number;
    }>;
    const map = new Map<string, { mtimeMs: number; size: number }>();
    for (const r of rows) {
      map.set(r.file_path, { mtimeMs: r.mtime_ms, size: r.file_size });
    }
    return map;
  }

  /** One file's stored stat by canonical path (indexed), for callers that check a few files. */
  getFileStat(filePath: string): { mtimeMs: number; size: number } | undefined {
    const r = this.stmts.fileStat.get(filePath) as
      | { mtime_ms: number; file_size: number }
      | undefined;
    return r ? { mtimeMs: r.mtime_ms, size: r.file_size } : undefined;
  }

  /** Persisted search bodies (conversation id → text) used to seed a new scanner. */
  getSearchTexts(): Map<string, string> {
    const rows = this.db.prepare("SELECT id, body FROM conversation_search_text").all() as Array<{
      id: string;
      body: string;
    }>;
    return new Map(rows.map((r) => [r.id, r.body]));
  }

  /** Store one conversation's search body (a refreshed file). */
  upsertSearchText(id: string, body: string): void {
    this.db
      .prepare(
        "INSERT INTO conversation_search_text (id, body) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET body = excluded.body",
      )
      .run(id, body);
  }

  /** Replace the stored search bodies with `texts`; ids absent from it are dropped. */
  replaceSearchTexts(texts: Map<string, string>): void {
    const upsert = this.db.prepare(
      "INSERT INTO conversation_search_text (id, body) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET body = excluded.body WHERE body != excluded.body",
    );
    const tx = this.db.transaction(() => {
      const keep = new Set(texts.keys());
      const del = this.db.prepare("DELETE FROM conversation_search_text WHERE id = ?");
      for (const { id } of this.db
        .prepare("SELECT id FROM conversation_search_text")
        .all() as Array<{ id: string }>) {
        if (!keep.has(id)) del.run(id);
      }
      for (const [id, body] of texts) upsert.run(id, body);
    });
    tx();
  }

  getScannerStatCache(): Map<string, { stat: FileStatEntry; meta: ConversationMeta }> {
    const rows = this.stmts.allScannerStatCacheRows.all() as Array<{
      file_path: string;
      mtime_ms: number;
      file_size: number;
      scanner_meta_json: string;
    }>;
    const map = new Map<string, { stat: FileStatEntry; meta: ConversationMeta }>();
    for (const r of rows) {
      try {
        const meta = JSON.parse(r.scanner_meta_json) as ConversationMeta;
        map.set(r.file_path, {
          stat: { mtimeMs: r.mtime_ms, size: r.file_size },
          meta,
        });
      } catch {
        // Ignore malformed legacy/cache rows; the scanner will parse the file.
      }
    }
    return map;
  }

  /**
   * Conversation id for a JSONL path, or null when no row exists yet. Resolves
   * by file_path (NOT conversationIdForFile) so codex rollout files — named
   * rollout-<ts>-<uuid>.jsonl, whose stem is not the row id — resolve correctly.
   */
  getIdByFilePath(filePath: string): string | null {
    const key = canonicalizeFilePath(filePath);
    const row = this.stmts.getIdByFilePath.get(key) as { id: string } | undefined;
    return row?.id ?? null;
  }

  getMetaById(id: string): ConversationListItem | null {
    const row = this.stmts.getFullById.get(id) as MetaRow | undefined;
    if (!row) return null;
    return {
      id: row.id,
      filePath: row.file_path,
      hasMessages: row.has_messages === null ? null : row.has_messages === 1,
      isSubagent: row.is_subagent === null ? null : row.is_subagent === 1,
      parentConversationId: row.parent_conversation_id,
      projectId: row.project_id,
      projectPath: row.project_path,
      projectRoot: row.project_root,
      worktreePath: row.worktree_path,
      projectName: row.project_name,
      title: row.title,
      model: row.model,
      account: row.account,
      branch: row.branch,
      messageCount: row.message_count,
      lastActivity: row.last_activity
        ? new Date(row.last_activity).toISOString()
        : new Date(0).toISOString(),
      firstMessage: row.first_message,
      lastMessage: row.last_message,
      preview: row.preview,
      source: row.source,
      provider: row.provider ?? CLAUDE_CODE_PROVIDER,
      isImportedFromClaude: row.is_imported_from_claude === 1,
      isImportedFromCodex: row.is_imported_from_codex === 1,
      isImportedFromCursor: row.is_imported_from_cursor === 1,
      teamName: row.team_name,
      deletedAt: row.deleted_at ? new Date(row.deleted_at).toISOString() : null,
    };
  }

  setConversationProjectId(conversationId: string, projectId: string): void {
    this.stmts.setConversationProjectId.run(projectId, conversationId);
  }

  markAsStreamer(id: string): void {
    this.stmts.markAsStreamer.run(id);
  }

  getLatestConversation(): { id: string; lastActivity: string | null } | null {
    const row = this.stmts.getLatestConversation.get() as
      | { id: string; last_activity: number | null }
      | undefined;
    if (!row) return null;
    return {
      id: row.id,
      lastActivity: row.last_activity ? new Date(row.last_activity).toISOString() : null,
    };
  }

  hasOrphanProjectId(): boolean {
    return this.stmts.hasOrphanProjectId.get() !== undefined;
  }

  listConversationsForProjectBackfill(): Array<{
    id: string;
    projectPath: string | null;
    projectId: string | null;
    lastActivity: string | null;
  }> {
    const rows = this.stmts.listConversationsForProjectBackfill.all() as Array<{
      id: string;
      project_path: string | null;
      project_id: string | null;
      last_activity: number | null;
    }>;
    return rows.map((r) => ({
      id: r.id,
      projectPath: r.project_path,
      projectId: r.project_id,
      lastActivity: r.last_activity ? new Date(r.last_activity).toISOString() : null,
    }));
  }

  getConversationTail(id: string): CachedTail | null {
    const row = this.stmts.getTail.get(id) as TailRow | undefined;
    if (!row) return null;
    return {
      conversationId: id,
      messages: JSON.parse(row.messages_json) as CachedTailMessage[],
      tailSize: row.tail_size,
    };
  }

  hasConversation(id: string): boolean {
    return !!this.stmts.getById.get(id);
  }

  /**
   * Hides a conversation from every list/get read path without touching its
   * JSONL or the row itself — just a `deleted_at` flag, so an upsert from a
   * later rescan (the file is still on disk) leaves it alone rather than
   * resurrecting it. Returns true if this call is what set the flag.
   *
   * Not preserved across the cache-integrity monitor's `reset_rescan` action,
   * which wipes and rebuilds `conversation_meta` from scratch — an explicit
   * operator recovery step, not routine background rescanning.
   */
  softDeleteConversation(id: string): boolean {
    return this.stmts.softDeleteById.run(Date.now(), id).changes > 0;
  }

  upsertSessionName(sessionId: string, name: string): void {
    this.stmts.upsertSessionName.run(sessionId, name, ++this.nameSeq);
  }

  getSessionName(sessionId: string): string | null {
    const row = this.stmts.getSessionName.get(sessionId) as { name: string } | undefined;
    return row?.name ?? null;
  }

  listSessionNames(): Record<string, string> {
    const rows = this.stmts.listSessionNames.all() as { session_id: string; name: string }[];
    return Object.fromEntries(rows.map((r) => [r.session_id, r.name]));
  }

  invalidate(id?: string): void {
    if (id) {
      const meta = this.getMetaById(id);
      if (meta) this.classifiers.delete(canonicalizeFilePath(meta.filePath));
      this.stmts.deleteTailById.run(id);
      this.stmts.deleteById.run(id);
      this.forgetFileIndexId(id);
    } else {
      this.classifiers.clear();
      this.db.transaction(() => {
        this.stmts.deleteTailAll.run();
        this.stmts.deleteAll.run();
        this.searchIndex.clearMarker();
      })();
      this.fileIndex.clear();
    }
  }

  /**
   * Drop the cached row for a file. Two callers with opposite intent:
   *  - a directory-watch "change" event (the file was appended to) — pass
   *    `skipIfTailed: true`, which NEVER deletes (upsert-or-leave). A change
   *    event fires on every external append; deleting here flickers the
   *    conversation out of /api/conversations — whether it's a live-tailed row
   *    the updateFromLines/warm-up path just wrote (CRITICAL #2; both watchers
   *    fire on the same append with no ordering guarantee) OR a refresh-created
   *    untailed row (a ?refresh=1 upsert never populates a tail, so the old
   *    "delete when untailed" behavior made it vanish on its next append with no
   *    client action). The live-tail path owns the row's content and the
   *    debounced rescan re-derives metadata, so leaving the row loses nothing.
   *  - a genuine unlink (the file is gone) — leave `skipIfTailed` false so the
   *    row is always removed, otherwise a deleted session ghosts in the cache.
   */
  invalidateByFilePath(filePath: string, opts?: { skipIfTailed?: boolean }): string | null {
    // Canonicalize so a native-separator path (chokidar) matches the
    // forward-slash file_path a scanner upsert wrote (P1.a).
    const key = canonicalizeFilePath(filePath);
    // By path, before the row lookup: a document can exist without a row.
    if (!opts?.skipIfTailed) this.searchIndex.remove(key);
    const row = this.stmts.getIdByFilePath.get(key) as { id: string } | undefined;
    if (!row) return null;
    // Change path: never delete (upsert-or-leave). Only the unlink path (no opts)
    // removes the row.
    if (opts?.skipIfTailed) return null;
    this.invalidate(row.id);
    return row.id;
  }

  /**
   * Drop rows whose `file_path` no longer exists on disk AND which have no
   * cached tail to fall back to. Rows with a tail are left alone so
   * `handleGetConversation` can still serve the cached tail even when the
   * JSONL has been deleted.
   */
  pruneGhostFiles(exists: (filePath: string) => boolean = existsSync): string[] {
    const rows = this.stmts.allFilePaths.all() as { id: string; file_path: string }[];
    const ghosts: string[] = [];
    const prune = this.db.transaction((ids: string[]) => {
      for (const id of ids) {
        this.stmts.deleteTailById.run(id);
        this.stmts.deleteById.run(id);
      }
    });
    for (const row of rows) {
      if (exists(row.file_path)) continue;
      // Tailed or not: a deleted transcript is viewable from its tail, not searchable.
      this.searchIndex.remove(row.file_path);
      if (this.stmts.hasTail.get(row.id)) continue;
      ghosts.push(row.id);
    }
    if (ghosts.length > 0) {
      prune(ghosts);
      for (const id of ghosts) this.forgetFileIndexId(id);
    }
    this.searchIndex.collectGarbage(exists);
    return ghosts;
  }

  /**
   * Reconcile the cache against the authoritative set of conversation file
   * paths a fresh scan surfaced: drop any cached row whose `file_path` is not
   * in `livePaths` (removed from disk, or now filtered out — e.g. became an
   * agent JSONL). This is the "removed conversations" half of a ?refresh=1
   * reconcile; the additions/updates half is upsertFromScannerMeta.
   *
   * Skip semantics depend on whether the file still exists on disk:
   *  - File GONE from disk → always removed, tail or not. This matches the old
   *    invalidate()+rebuild behavior (a deleted conversation must disappear on
   *    refresh) and keeps refresh=1 truthful about removals. NOTE: this is an
   *    INTENTIONAL divergence from pruneGhostFiles(), which KEEPS tailed ghosts
   *    so their cached history stays viewable on a background prune. refresh=1
   *    has the opposite contract (mobile relies on removals being reflected), so
   *    do not "unify" the two — they serve different purposes.
   *  - File STILL on disk but absent from `livePaths` → the CRITICAL #2 race:
   *    the scan snapshot predates a just-created (and now live-tailed) file.
   *    A tailed row here is actively maintained from real content, so it is
   *    kept — dropping it would flicker the active conversation out of
   *    /api/conversations. An untailed on-disk row not in the snapshot is a
   *    transient scan/discovery gap; it is left alone (not removed) and the
   *    next reconcile picks it up, rather than risk removing a real file the
   *    scan simply hasn't surfaced yet.
   * Returns the removed IDs.
   */
  reconcileDeletions(
    livePaths: Set<string>,
    opts?: { exists?: (filePath: string) => boolean },
  ): string[] {
    const exists = opts?.exists ?? existsSync;
    const rows = this.stmts.allFilePaths.all() as { id: string; file_path: string }[];
    const removed: string[] = [];
    const drop = this.db.transaction((ids: string[]) => {
      for (const id of ids) {
        this.stmts.deleteTailById.run(id);
        this.stmts.deleteById.run(id);
      }
    });
    for (const row of rows) {
      if (livePaths.has(row.file_path)) continue;
      // Not in the scan snapshot. If the file is gone from disk, it's a genuine
      // deletion — remove it. If it still exists, this is a scan/discovery gap
      // (the CRITICAL #2 race for live files); leave it for the next reconcile.
      if (exists(row.file_path)) {
        this.reconcileClassification(row.file_path);
        continue;
      }
      removed.push(row.id);
    }
    if (removed.length > 0) {
      drop(removed);
      for (const id of removed) this.forgetFileIndexId(id);
    }
    this.searchIndex.collectGarbage(exists);
    return removed;
  }

  /**
   * Read-only: list cached rows whose `file_path` no longer exists on disk.
   * Unlike pruneGhostFiles/reconcileDeletions this mutates nothing — it just
   * reports drift for the CacheIntegrityMonitor to classify. `tailed` flags
   * rows that still have cached history (which pruneGhostFiles would keep).
   */
  listMissingFiles(
    exists: (filePath: string) => boolean = existsSync,
  ): { id: string; filePath: string; title: string | null; tailed: boolean }[] {
    const rows = this.stmts.allFilePathsWithTitle.all() as {
      id: string;
      file_path: string;
      title: string | null;
    }[];
    const missing: { id: string; filePath: string; title: string | null; tailed: boolean }[] = [];
    for (const row of rows) {
      if (exists(row.file_path)) continue;
      missing.push({
        id: row.id,
        filePath: row.file_path,
        title: row.title,
        tailed: !!this.stmts.hasTail.get(row.id),
      });
    }
    return missing;
  }

  /**
   * Drop the given conversation ids outright — main row, tail, and message
   * index — regardless of whether they have a tail. Used by the cache-integrity
   * resolution actions (prune_all / prune_selected). Returns the count dropped.
   */
  dropRowsById(ids: string[]): number {
    if (ids.length === 0) return 0;
    const drop = this.db.transaction((toDrop: string[]) => {
      let n = 0;
      for (const id of toDrop) {
        this.stmts.deleteTailById.run(id);
        this.stmts.deleteMessageIndex.run(id);
        n += this.stmts.deleteById.run(id).changes;
      }
      return n;
    });
    const dropped = drop(ids);
    for (const id of ids) this.forgetFileIndexId(id);
    return dropped;
  }

  /**
   * Wipe all cached conversation state — meta, tails, and message index — and
   * reset the in-memory file index. Only called by the `reset_rescan`
   * resolution action, which repopulates from a fresh disk scan afterward.
   */
  clearAll(): void {
    this.classifiers.clear();
    this.db.transaction(() => {
      this.stmts.deleteTailAll.run();
      this.stmts.deleteAll.run();
      this.db.exec("DELETE FROM conversation_message_index");
      // The documents stay: the transcripts did not change, and deleting them
      // row by row blocks the event loop for seconds.
      this.searchIndex.clearMarker();
    })();
    this.fileIndex = new Map();
  }
}
