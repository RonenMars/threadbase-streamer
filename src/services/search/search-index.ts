import {
  type ConversationMeta,
  SEARCH_DOC_VERSION,
  type SearchDocument,
  toMatchQuery,
} from "@threadbase-sh/scanner";
import type Database from "better-sqlite3";
import { existsSync, readFileSync, statSync } from "fs";
import { join } from "path";
import { resolveMigrationsDir } from "../../db/sqlite-migrate";
import { getLogger } from "../../logger";
import { canonicalizeFilePath } from "../../utils/canonicalizeFilePath";

type Stat = { mtimeMs: number; size: number };
type PendingDoc = { meta: ConversationMeta; doc: SearchDocument; stat: Stat; chars: number };

const FLUSH_DOCS = 10;
const MAX_PENDING_DOCS = 2000;
const MAX_PENDING_CHARS = 64 * 1024 * 1024;
// How long a write may hold the event loop waiting for another process's lock.
const LOCK_WAIT_MS = 50;
const RETRY_MIN_MS = 1000;
const RETRY_MAX_MS = 60_000;
const MIGRATION = "034_create_conversation_fts.sql";

const HIT_OPEN = "\u0002";
const HIT_CLOSE = "\u0003";

const TOKEN = /[\p{L}\p{N}\p{Co}]+/gu;
// Below this a word is too short for one edit to mean anything ("cot" is not "cat").
const FUZZY_MIN_LENGTH = 4;
const FUZZY_LONG_LENGTH = 8;
const FUZZY_NEIGHBOURS = 5;

/** Optimal string alignment distance (a swap of neighbours is one edit), or max + 1 once it exceeds max. */
function editDistance(a: string, b: string, max: number): number {
  let prev2: number[] = [];
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let d = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d = Math.min(d, prev2[j - 2] + 1);
      }
      row.push(d);
      best = Math.min(best, d);
    }
    if (best > max) return max + 1;
    prev2 = prev;
    prev = row;
  }
  return prev[b.length];
}

export interface SearchQueryOptions {
  query: string;
  limit: number;
  offset: number;
  // Same meaning as the /api/search filters; `since`/`until` are epoch ms.
  provider?: string;
  projectPath?: string;
  branch?: string;
  since?: number;
  until?: number;
}

export interface SearchHit {
  id: string;
  meta: ConversationMeta;
  /** Higher is better. */
  score: number;
  /** One FTS snippet per body column, hit terms wrapped in control characters. Empty without a hit. */
  snippets: { text: string; thinking: string; tools: string };
}

/** Turns an FTS snippet's control-character markers into offsets into the clean text. */
export function parseFtsSnippet(raw: string): {
  snippet: string;
  highlights: Array<{ start: number; end: number }>;
} {
  let snippet = "";
  let start = -1;
  const highlights: Array<{ start: number; end: number }> = [];
  for (const ch of raw) {
    if (ch === HIT_OPEN) start = snippet.length;
    else if (ch === HIT_CLOSE) {
      if (start >= 0) highlights.push({ start, end: snippet.length });
      start = -1;
    } else snippet += ch;
  }
  return { snippet, highlights };
}

// Subagent and teammate transcripts are never returned by search.
function isSearchable(meta: ConversationMeta): boolean {
  return !meta.isSubagent && !meta.isTeammate;
}

/**
 * Writes the conversation_fts tables in cache.db. Documents arrive from the
 * scanner's onSearchDocument hook and are queued, then written a few at a time
 * so a backfill of the whole corpus never holds the event loop for long.
 */
export class SearchIndex {
  // null = delete the document. Last write per path wins, so a delete replaces a
  // queued document instead of racing it.
  private readonly pending = new Map<string, PendingDoc | null>();
  private pendingChars = 0;
  private scheduled = false;
  private immediate: NodeJS.Immediate | undefined;
  private timer: NodeJS.Timeout | undefined;
  private retryMs = 0;
  // Bumped whenever the index loses something a running scan may already have
  // counted as present; that scan can then not mark the index complete.
  private generation = 0;
  private scanComplete = false;
  private overflowing = false;
  private stopped = false;
  private markerVersion: number;
  private flushMs: number[] = [];
  private readonly log = getLogger("search-index");
  private readonly stmts;
  private readonly writeBatch;

  constructor(
    private readonly db: Database.Database,
    private readonly isAgentFile: (filePath: string) => boolean,
    private readonly migrationsDir = resolveMigrationsDir(),
  ) {
    this.stmts = {
      getDoc: db.prepare(
        "SELECT doc_id, mtime_ms AS mtimeMs, file_size AS size, doc_version AS version FROM conversation_fts_docs WHERE file_path = ?",
      ),
      upsertDoc: db.prepare(
        `INSERT INTO conversation_fts_docs (file_path, mtime_ms, file_size, doc_version) VALUES (?, ?, ?, ?)
         ON CONFLICT(file_path) DO UPDATE SET mtime_ms = excluded.mtime_ms, file_size = excluded.file_size, doc_version = excluded.doc_version
         RETURNING doc_id`,
      ),
      deleteDoc: db.prepare("DELETE FROM conversation_fts_docs WHERE doc_id = ?"),
      insertText: db.prepare(
        `INSERT INTO conversation_fts (rowid, text, thinking, tools, project_name, session_name, session_id, branch, model, tool_names)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ),
      deleteText: db.prepare("DELETE FROM conversation_fts WHERE rowid = ?"),
      rowless: db.prepare(
        `SELECT d.file_path FROM conversation_fts_docs d
         LEFT JOIN conversation_meta m ON m.file_path = d.file_path WHERE m.file_path IS NULL`,
      ),
      getMarker: db.prepare(
        "SELECT doc_version AS version FROM conversation_fts_state WHERE id = 1",
      ),
      // max(): a process on an older scanner must not lower a newer one's marker.
      setMarker: db.prepare(
        `INSERT INTO conversation_fts_state (id, doc_version, completed_at) VALUES (1, ?, ?)
         ON CONFLICT(id) DO UPDATE SET doc_version = max(doc_version, excluded.doc_version), completed_at = excluded.completed_at
         RETURNING doc_version AS version`,
      ),
      clearMarker: db.prepare("DELETE FROM conversation_fts_state"),
      // Rank, filter and cut the page first; only the page's rows then pay for
      // snippet(), which reads the stored text. The same visibility rule as the
      // list: a deleted, subagent or known-empty conversation is never a hit.
      query: db.prepare(
        `WITH page AS (
           SELECT f.rowid AS doc_id, m.id AS id, m.scanner_meta_json AS json, f.rank AS rank,
                  count(*) OVER () AS total
           FROM conversation_fts f
           JOIN conversation_fts_docs d ON d.doc_id = f.rowid
           JOIN conversation_meta m ON m.file_path = d.file_path
           WHERE conversation_fts MATCH @match
             AND m.deleted_at IS NULL AND m.is_subagent IS NOT 1 AND m.has_messages IS NOT 0
             AND (@provider IS NULL OR m.provider = @provider)
             AND (@projectPath IS NULL OR m.project_path = @projectPath)
             AND (@branch IS NULL OR m.branch = @branch)
             AND (@since IS NULL OR m.last_activity >= @since)
             AND (@until IS NULL OR m.last_activity <= @until)
           ORDER BY f.rank LIMIT @limit OFFSET @offset
         )
         SELECT p.id, p.json, p.rank, p.total,
                snippet(conversation_fts, 0, char(2), char(3), '…', 16) AS text,
                snippet(conversation_fts, 1, char(2), char(3), '…', 16) AS thinking,
                snippet(conversation_fts, 2, char(2), char(3), '…', 16) AS tools
         FROM page p JOIN conversation_fts ON conversation_fts.rowid = p.doc_id
         WHERE conversation_fts MATCH @match
         ORDER BY p.rank`,
      ),
      queryTotal: db.prepare(
        `SELECT count(*) AS total
         FROM conversation_fts f
         JOIN conversation_fts_docs d ON d.doc_id = f.rowid
         JOIN conversation_meta m ON m.file_path = d.file_path
         WHERE conversation_fts MATCH @match
           AND m.deleted_at IS NULL AND m.is_subagent IS NOT 1 AND m.has_messages IS NOT 0
           AND (@provider IS NULL OR m.provider = @provider)
           AND (@projectPath IS NULL OR m.project_path = @projectPath)
           AND (@branch IS NULL OR m.branch = @branch)
           AND (@since IS NULL OR m.last_activity >= @since)
           AND (@until IS NULL OR m.last_activity <= @until)`,
      ),
    };
    this.writeBatch = db.transaction((batch: Array<[string, PendingDoc | null]>) => {
      for (const [path, entry] of batch) this.writeOne(path, entry);
    });
    this.markerVersion =
      (this.stmts.getMarker.get() as { version: number } | undefined)?.version ?? 0;
  }

  /** Every searchable conversation has a document, so search can rely on the index. */
  get ready(): boolean {
    return !this.stopped && this.markerVersion >= SEARCH_DOC_VERSION;
  }

  /**
   * Ranked, filtered, paged search over the index. Null when the index is not
   * complete, so the caller can answer from the in-memory engine; a query that
   * throws is the caller's to catch for the same reason.
   */
  query(opts: SearchQueryOptions): { hits: SearchHit[]; total: number } | null {
    if (!this.ready) return null;
    const match = toMatchQuery(opts.query);
    if (!match) return { hits: [], total: 0 };
    const exact = this.run(match, opts);
    if (exact.total > 0) return exact;
    // Only a query with no hits is retried, so the common path pays nothing.
    const corrected = this.correct(opts.query);
    return corrected ? this.run(corrected, opts) : exact;
  }

  /**
   * The query with each word the index has never seen swapped for the indexed
   * words closest to it. Null when no word needed it or none had a neighbour.
   */
  private correct(query: string): string | null {
    // fts5vocab lists every indexed term; a temp table needs no migration.
    this.db.exec(
      "CREATE VIRTUAL TABLE IF NOT EXISTS temp.conversation_fts_vocab USING fts5vocab(main, conversation_fts, row)",
    );
    let changed = false;
    const words = query.split(/\s+/).filter((w) => toMatchQuery(w));
    const phrases = words.map((word) => {
      const exact = toMatchQuery(word) as string;
      const tokens = word.match(TOKEN) ?? [];
      const token = tokens[0]?.toLowerCase() ?? "";
      if (tokens.length !== 1 || token.length < FUZZY_MIN_LENGTH) return exact;
      const near = this.neighbours(token);
      if (near.length === 0) return exact;
      changed = true;
      return `(${near.map((t) => `"${t}"`).join(" OR ")})`;
    });
    return changed ? phrases.join(" AND ") : null;
  }

  /** Indexed terms within one edit (two for a long word) of a word the index lacks. */
  private neighbours(token: string): string[] {
    const vocab = this.db.prepare(
      "SELECT term, doc FROM temp.conversation_fts_vocab WHERE term >= ? AND term < ?",
    );
    const after = (t: string) =>
      t.slice(0, -1) + String.fromCharCode(t.charCodeAt(t.length - 1) + 1);
    // Every word is a prefix, so any continuation of it is a hit rather than a typo.
    if (vocab.get(token, after(token))) return [];
    const max = token.length >= FUZZY_LONG_LENGTH ? 2 : 1;
    // A typo rarely lands on the first letter, which keeps the candidates to one letter's terms.
    const first = token.slice(0, 1);
    const found: Array<{ term: string; doc: number; dist: number }> = [];
    for (const row of vocab.all(first, after(first)) as Array<{ term: string; doc: number }>) {
      if (Math.abs(row.term.length - token.length) > max) continue;
      const dist = editDistance(token, row.term, max);
      if (dist <= max) found.push({ ...row, dist });
    }
    found.sort((a, b) => a.dist - b.dist || b.doc - a.doc);
    return found.slice(0, FUZZY_NEIGHBOURS).map((f) => f.term);
  }

  private run(match: string, opts: SearchQueryOptions): { hits: SearchHit[]; total: number } {
    const params = {
      match,
      provider: opts.provider ?? null,
      projectPath: opts.projectPath ?? null,
      branch: opts.branch ?? null,
      since: opts.since ?? null,
      until: opts.until ?? null,
    };
    const rows = this.stmts.query.all({
      ...params,
      limit: opts.limit,
      offset: opts.offset,
    }) as Array<{
      id: string;
      json: string | null;
      rank: number;
      total: number;
      text: string;
      thinking: string;
      tools: string;
    }>;
    const hits = rows.flatMap((r) => {
      if (!r.json) return [];
      return [
        {
          id: r.id,
          meta: JSON.parse(r.json) as ConversationMeta,
          score: -r.rank,
          snippets: { text: r.text, thinking: r.thinking, tools: r.tools },
        },
      ];
    });
    // A page past the end has no row to carry the count.
    const total =
      rows[0]?.total ??
      (opts.offset > 0 ? (this.stmts.queryTotal.get(params) as { total: number }).total : 0);
    return { hits, total };
  }

  /** Write what is queued now, so a query right after an enqueue sees it. */
  flushNow(): void {
    while (this.pending.size > 0 && !this.stopped) {
      const before = this.pending.size;
      this.flush();
      // A failed write backs off through the timer; the next flush retries it.
      if (this.pending.size >= before) return;
    }
  }

  /**
   * Whether the file must be parsed to get its document. False for files that
   * never get one, and once writing has stopped: either would otherwise be
   * parsed again on every scan.
   */
  needs(meta: ConversationMeta, stat: Stat): boolean {
    if (this.stopped || !isSearchable(meta)) return false;
    const doc = this.latest(canonicalizeFilePath(meta.filePath));
    return !(doc && isCurrent(doc, stat)) && !this.isAgentFile(meta.filePath);
  }

  enqueue(meta: ConversationMeta, doc: SearchDocument, stat: Stat): void {
    if (this.stopped) return;
    try {
      const path = canonicalizeFilePath(meta.filePath);
      // Indexed before its first sidechain or teamName line was parsed.
      if (!isSearchable(meta)) {
        this.remove(path);
        return;
      }
      const prior = this.latest(path);
      if (prior && isCurrent(prior, stat)) return;
      // Several scanners can parse one file, so a slow parse of older content may
      // arrive last. An older stat that matches the disk is a file restored with
      // its old mtime, and is the truth.
      if (prior && isOlder(stat, prior) && !matchesDisk(meta.filePath, stat)) return;
      if (this.isAgentFile(meta.filePath)) {
        this.remove(path);
        return;
      }
      const chars = doc.text.length + doc.thinking.length + doc.tools.length;
      if (
        !this.pending.get(path) &&
        (this.pending.size >= MAX_PENDING_DOCS || this.pendingChars + chars > MAX_PENDING_CHARS)
      ) {
        if (!this.overflowing)
          this.log.warn("Search index queue is full; documents wait for the next scan", {
            event: "search_index.queue_full",
          });
        this.overflowing = true;
        this.markIncomplete();
        return;
      }
      this.setPending(path, { meta, doc, stat, chars });
    } catch (err) {
      this.markIncomplete();
      this.log.warn("Search index could not queue a document", {
        event: "search_index.enqueue_failed",
        filePath: meta.filePath,
        err,
      });
    }
  }

  remove(filePath: string): void {
    if (this.stopped) return;
    const path = canonicalizeFilePath(filePath);
    if (this.pending.has(path) || this.storedDoc(path)) this.setPending(path, null);
  }

  /**
   * Delete documents that have no conversation row and whose file is gone or is
   * an agent transcript. A row-less document whose file exists stays: the row is
   * missing only until the next upsert. Callers hold the cache-integrity freeze.
   */
  collectGarbage(exists: (filePath: string) => boolean = existsSync): void {
    if (this.stopped) return;
    for (const { file_path } of this.stmts.rowless.all() as Array<{ file_path: string }>) {
      if (!exists(file_path) || this.isAgentFile(file_path)) this.remove(file_path);
    }
    for (const [path, entry] of this.pending) if (entry && !exists(path)) this.remove(path);
  }

  /**
   * Call before a full scan picks the files it will parse; call the result once
   * the scan has succeeded. The index is marked complete when the queue drains,
   * unless something was lost in between.
   */
  beginScan(): () => void {
    const generation = this.generation;
    return () => {
      if (generation !== this.generation || this.stopped) return;
      this.scanComplete = true;
      this.settle();
    };
  }

  /** The rows search joins to are being wiped; a later full scan marks it complete again. */
  clearMarker(): void {
    this.stmts.clearMarker.run();
    this.markerVersion = 0;
    this.markIncomplete();
  }

  /** Stop before the database closes. Queued documents are re-parsed by the next scan. */
  close(): void {
    this.stopped = true;
    this.clearPending();
  }

  private storedDoc(path: string) {
    return this.stmts.getDoc.get(path) as (Stat & { doc_id: number; version: number }) | undefined;
  }

  /** The version the index holds, or will hold once the queue is written. */
  private latest(path: string): (Stat & { version: number }) | undefined {
    const queued = this.pending.get(path);
    if (queued === null) return undefined;
    return queued ? { ...queued.stat, version: SEARCH_DOC_VERSION } : this.storedDoc(path);
  }

  private markIncomplete(): void {
    this.generation++;
    this.scanComplete = false;
  }

  private setPending(path: string, entry: PendingDoc | null): void {
    this.pendingChars += (entry?.chars ?? 0) - (this.pending.get(path)?.chars ?? 0);
    this.pending.set(path, entry);
    this.schedule();
  }

  private clearPending(): void {
    this.pending.clear();
    this.pendingChars = 0;
    clearImmediate(this.immediate);
    clearTimeout(this.timer);
    this.scheduled = false;
  }

  private schedule(): void {
    if (this.scheduled || this.stopped) return;
    this.scheduled = true;
    const run = () => {
      this.scheduled = false;
      this.flush();
    };
    if (this.retryMs > 0) this.timer = setTimeout(run, this.retryMs).unref();
    else this.immediate = setImmediate(run);
  }

  private flush(): void {
    const batch: Array<[string, PendingDoc | null]> = [];
    for (const item of this.pending) if (batch.push(item) === FLUSH_DOCS) break;
    const started = performance.now();
    try {
      // IMMEDIATE takes the write lock up front; a deferred read that upgrades
      // fails at once if another process committed in between.
      this.withShortLockWait(() => this.writeBatch.immediate(batch));
    } catch (err) {
      this.onFlushError(err, batch);
      return;
    }
    this.retryMs = 0;
    this.drop(batch);
    if (!this.ready) this.flushMs.push(performance.now() - started);
    if (this.pending.size > 0) this.schedule();
    else {
      this.overflowing = false;
      this.settle();
    }
  }

  private drop(batch: Array<[string, PendingDoc | null]>): void {
    for (const [path, entry] of batch) {
      this.pending.delete(path);
      this.pendingChars -= entry?.chars ?? 0;
    }
  }

  private writeOne(path: string, entry: PendingDoc | null): void {
    const stored = this.storedDoc(path);
    if (stored) this.stmts.deleteText.run(stored.doc_id);
    if (!entry) {
      if (stored) this.stmts.deleteDoc.run(stored.doc_id);
      return;
    }
    const { meta, doc, stat } = entry;
    const { doc_id } = this.stmts.upsertDoc.get(
      path,
      stat.mtimeMs,
      stat.size,
      SEARCH_DOC_VERSION,
    ) as { doc_id: number };
    this.stmts.insertText.run(
      doc_id,
      doc.text,
      doc.thinking,
      doc.tools,
      meta.projectName,
      meta.sessionName,
      meta.sessionId,
      meta.gitBranch,
      meta.model,
      meta.toolNames.join(" "),
    );
  }

  private onFlushError(err: unknown, batch: Array<[string, PendingDoc | null]>): void {
    const code = String((err as { code?: unknown }).code ?? "");
    if (/^SQLITE_(BUSY|LOCKED)/.test(code)) {
      this.retryMs = Math.min(RETRY_MAX_MS, Math.max(RETRY_MIN_MS, this.retryMs * 2));
      this.schedule();
    } else if (code === "SQLITE_FULL") {
      this.stop("the disk is full", err);
    } else if (/^SQLITE_(CORRUPT|NOTADB)/.test(code)) {
      this.rebuild(err);
    } else {
      // Not retryable: leave these for the next scan instead of looping on them.
      this.drop(batch);
      this.markIncomplete();
      this.log.warn("Search index write failed", { event: "search_index.write_failed", err });
      if (this.pending.size > 0) this.schedule();
    }
  }

  /** Give up writing for the life of the process. */
  private stop(reason: string, err: unknown): void {
    this.stopped = true;
    this.clearPending();
    this.log.error(`Search index stopped: ${reason}`, { event: "search_index.stopped", err });
    try {
      this.withShortLockWait(() => this.clearMarker());
    } catch {
      // The delete needs disk space too; `ready` is already false in this process.
    }
  }

  /** Drop and recreate the tables. The next scan finds no documents and refills them. */
  private rebuild(cause: unknown): void {
    this.clearPending();
    this.markIncomplete();
    this.markerVersion = 0;
    this.log.error("Search index is corrupt; rebuilding it", {
      event: "search_index.rebuild",
      err: cause,
    });
    try {
      const schema = readFileSync(join(this.migrationsDir, MIGRATION), "utf-8");
      this.withShortLockWait(() =>
        this.db
          .transaction(() => {
            this.db.exec(
              "DROP TABLE conversation_fts; DROP TABLE conversation_fts_docs; DROP TABLE conversation_fts_state;",
            );
            this.db.exec(schema);
          })
          .immediate(),
      );
    } catch (err) {
      this.stop("it could not be rebuilt", err);
    }
  }

  private settle(): void {
    if (!this.scanComplete || this.pending.size > 0) return;
    this.scanComplete = false;
    if (this.ready) return;
    try {
      this.withShortLockWait(() => {
        const row = this.stmts.setMarker.get(SEARCH_DOC_VERSION, Date.now()) as { version: number };
        this.markerVersion = row.version;
        // The backfill's writes inflated the WAL; give the space back once.
        this.db.pragma("wal_checkpoint(TRUNCATE)");
      });
    } catch (err) {
      // The next full scan tries again.
      this.log.warn("Search index could not be marked complete", {
        event: "search_index.marker_failed",
        err,
      });
      return;
    }
    const sorted = this.flushMs.sort((a, b) => a - b);
    this.flushMs = [];
    this.log.info("Search index is complete", {
      event: "search_index.ready",
      flushes: sorted.length,
      flushP95Ms: Math.round(sorted[Math.floor(sorted.length * 0.95)] ?? 0),
      flushMaxMs: Math.round(sorted.at(-1) ?? 0),
    });
  }

  // One connection on one thread, so nothing else runs under the shorter timeout.
  private withShortLockWait<T>(fn: () => T): T {
    const previous = this.db.pragma("busy_timeout", { simple: true }) as number;
    this.db.pragma(`busy_timeout = ${LOCK_WAIT_MS}`);
    try {
      return fn();
    } finally {
      this.db.pragma(`busy_timeout = ${previous}`);
    }
  }
}

// `>=`: two streamers with different scanner versions can share one cache.db
// without rewriting each other's documents forever.
function isCurrent(stored: Stat & { version: number }, stat: Stat): boolean {
  return (
    stored.mtimeMs === stat.mtimeMs &&
    stored.size === stat.size &&
    stored.version >= SEARCH_DOC_VERSION
  );
}

function isOlder(a: Stat, b: Stat): boolean {
  return a.mtimeMs < b.mtimeMs || (a.mtimeMs === b.mtimeMs && a.size < b.size);
}

function matchesDisk(filePath: string, stat: Stat): boolean {
  try {
    const s = statSync(filePath);
    return s.mtimeMs === stat.mtimeMs && s.size === stat.size;
  } catch {
    return false;
  }
}
