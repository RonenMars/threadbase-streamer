import {
  type Conversation,
  type ConversationMeta,
  ConversationScanner,
  type FileStatEntry,
} from "@threadbase-sh/scanner";
import { readdirSync, statSync } from "fs";
import { dirname, join } from "path";
import { defaultClaudeProjectsDir } from "./claude-accounts/resolve";
import type { ConversationCache } from "./conversation-cache";
import type { CacheMetadataRepository } from "./db/repositories/cacheMetadata.repository";
import type { ConversationsRepository } from "./db/repositories/conversations.repository";
import type { ProjectsRepository } from "./db/repositories/projects.repository";
import { getLogger } from "./logger";
import {
  CLAUDE_CODE_PROVIDER,
  CODEX_CLI_PROVIDER,
  COPILOT_PROVIDER,
  CURSOR_PROVIDER,
  GROK_BUILD_PROVIDER,
} from "./providers";
import { setCacheMetadata } from "./services/cache/cacheMetadata";
import type { CacheIntegrityMonitor } from "./services/cache-integrity/cacheIntegrityMonitor";
import { refreshConversationCache } from "./services/conversations/refreshConversationCache";
import { shouldRefreshProjectsFromHdd } from "./services/conversations/shouldRefreshProjectsFromHdd";
import {
  canonicalizeFilePath,
  canonicalLivePathSet,
  joinStatCacheByNativePath,
  toNativeFilePath,
} from "./utils/canonicalizeFilePath";
import { debounce } from "./utils/debounce";
import { isScannedSnapshotStale } from "./utils/isScannedSnapshotStale";

// A refresh that settled within this window is served from the current
// snapshot instead of re-parsing. Read path only: a post-write refresh is
// never throttled out (see refreshFileAfterWrite).
export const REFRESH_TTL_MS = 2000;

/** What a refresh request actually did — see refreshFileForRead/AfterWrite. */
export type RefreshOutcome =
  /** This request started the parse that covers it. */
  | "refreshed"
  /** It awaited a parse another request had already started or queued. */
  | "joined"
  /** Read path only: a parse fulfilled within REFRESH_TTL_MS, so none ran. */
  | "skipped";

export type RefreshResult = {
  outcome: RefreshOutcome;
  /**
   * The scanner's own answer for the covering pass: fresh metadata, or null
   * for a file that no longer parses (missing/empty — refreshFile drops it
   * from the indexes and returns null). Always null for "skipped", which is
   * the outcome to check before reading anything into a null meta.
   */
  meta: ConversationMeta | null;
};

type RefreshPass = Promise<ConversationMeta | null>;

const withOutcome = (outcome: RefreshOutcome, pass: RefreshPass): Promise<RefreshResult> =>
  pass.then((meta) => ({ outcome, meta }));

/**
 * Per-file refresh coordination. This state is the ONLY thing that calls
 * scanner.refreshFile for its path, which is what makes the post-write
 * guarantee hold: the scanner single-flights refreshFile internally, so a
 * caller that reached it directly during an in-flight parse would be handed
 * that parse's result — metadata read before the write it is asking about.
 */
type RefreshState = {
  /**
   * The scanner the recorded work belongs to. refreshFile indexes into one
   * instance, so a pass against a scanner that rescanForRefresh has since
   * swapped out can never satisfy a request against its replacement.
   */
  scanner: ConversationScanner;
  /**
   * The path as the first caller for this key spelled it. Kept native rather
   * than reusing the canonical map key, because the scanner is a native-path
   * consumer (its own canonicalPath() converts TO the platform separator) and
   * handing it the key would change what every existing caller passes.
   */
  filePath: string;
  /** The parse currently reading the file, if any. */
  active: RefreshPass | null;
  /**
   * When the last parse FULFILLED. A rejection leaves this alone: it observed
   * nothing about the file, so it must not tell the next read "recent enough".
   */
  completedAt: number;
  /**
   * The follow-up pass shared by every post-write request that arrived while
   * `active` was running. Started synchronously the moment `active` settles.
   */
  queued: { promise: RefreshPass; settle: (pass: RefreshPass) => void } | null;
};

export type ConversationReconcileMode = "files" | "full";

export type ScanProfile = {
  id: string;
  label: string;
  configDir: string;
  enabled: boolean;
  emoji: string;
};

/**
 * Everything ScannerManager reads from the server. Nullable collaborators are
 * thunks rather than values because they are opened during listen() and
 * rebound by the integrity monitor's reset-and-rescan — the same reason
 * ApiDeps passes `cache: () => ConversationCache | null`.
 */
export type ScannerManagerDeps = {
  scanProfiles: ScanProfile[] | undefined;
  codexRoots: string[];
  cursorRoots: string[];
  copilotRoots?: string[];
  /** Absolute Grok Build homes (`GROK_HOME` / `~/.grok`). Empty disables. */
  grokRoots?: string[];
  directoryDebounceMs: number;
  persistenceDisabled: boolean;
  cache: () => ConversationCache | null;
  cacheMonitor: () => CacheIntegrityMonitor | null;
  projectsRepo: () => ProjectsRepository | null;
  conversationsRepo: () => ConversationsRepository | null;
  cacheMetadataRepo: () => CacheMetadataRepository | null;
  trackCacheWrite: (task: Promise<unknown>) => void;
};

/**
 * Owns the conversation scanner's lifecycle and freshness state: which scanner
 * instance is current, whether a scan is in flight, which files went stale, and
 * the cache↔disk reconcile that closes the gap.
 *
 * Extracted from StreamerServer so scanner work stops editing the server file
 * (see docs/plans/2026-07-12-server-ts-split.md, PR 2).
 */
export class ScannerManager {
  private scanner: ConversationScanner | null = null;
  private scannerReady: Promise<unknown> | null = null;
  private scannerStale = false;
  private persistenceDisabled: boolean;
  private allScanners = new Set<ConversationScanner>();
  private stalePaths = new Set<string>();
  private reconcileInFlight: Promise<void> | null = null;
  private explicitReconcileInFlight: Promise<void> | null = null;
  // The scanner the last (re)scan built. Each one owns a full FlexSearch index
  // plus every transcript's text, about 230 MB on prod, and `allScanners` is only
  // there so close() can tear them down, so a superseded generation has to leave
  // it or every rescan stays reachable until the process dies (18 generations
  // were in the 2026-11-13 heap snapshot, at the 4.2 GB limit).
  private lastBuiltScanner: ConversationScanner | null = null;
  // Tells the search index that the scanner's full scan succeeded.
  private finishIndexing = new WeakMap<ConversationScanner, () => void>();
  private lastAutoFullReconcileAt = 0;
  // reconcileMode() returns "full" on every poll while a permanent drift
  // condition holds (e.g. an orphan row) — without a cooldown each poll
  // re-walks the whole corpus back-to-back. refresh=1 and per-file
  // reconciles go through other paths and are unaffected.
  private static readonly AUTO_FULL_RECONCILE_COOLDOWN_MS = 60_000;
  // Keyed canonically (canonicalizeFilePath), because that is the identity the
  // rest of the process keys refresh work by and the form the scanner reduces
  // its own in-flight key to. Bounded by the set of files ever refreshed; an
  // entry is overwritten, never duplicated, per path.
  private refreshState = new Map<string, RefreshState>();
  private log = getLogger("server");

  /**
   * Trailing-debounced "the directory changed" signal. Kept public because the
   * server wires it straight into the watcher callback and cancels it in
   * close(); `.cancel()` is part of its contract.
   */
  readonly markStaleDebounced: ReturnType<typeof debounce>;

  constructor(private deps: ScannerManagerDeps) {
    this.persistenceDisabled = deps.persistenceDisabled;
    this.markStaleDebounced = debounce(() => {
      if (this.scannerReady) {
        // Only arm when paths remain. takeStaleFiles may have drained them
        // while this debounce was pending; re-arming then would leave
        // scannerStale=true with an empty set, and the next "files" reconcile
        // would silently upgrade into a full-tree rescan (#409).
        if (this.stalePaths.size > 0) this.scannerStale = true;
      }
      // No adopted scanner yet, so there are no in-place indexes to refresh —
      // drop it and let the next get() build one. The recorded paths go with
      // it; the fresh scan covers them.
      else {
        this.scanner = null;
        this.stalePaths.clear();
      }
    }, deps.directoryDebounceMs);
  }

  // ─── state accessors ──────────────────────────────────────────────

  /** The current scanner without triggering a scan; null before the first one. */
  get current(): ConversationScanner | null {
    return this.scanner;
  }

  /** The in-flight (or settled) scan promise; null when no scanner was ever built. */
  get ready(): Promise<unknown> | null {
    return this.scannerReady;
  }

  get stale(): boolean {
    return this.scannerStale;
  }

  set stale(value: boolean) {
    this.scannerStale = value;
  }

  /** The stale-path set itself, so callers can add/clear/size it in place. */
  get staleFiles(): Set<string> {
    return this.stalePaths;
  }

  /** Drop the current scanner so the next get() builds a fresh one. */
  invalidate(): void {
    this.scanner = null;
    this.scannerReady = null;
  }

  /**
   * A new JSONL bound to a live session: the index must pick it up.
   *
   * Arm the stale flag when a scan already exists, so the next get() reconciles
   * in place. With no scanner yet there is nothing to mark, so drop it instead
   * and let the next get() build one. Exactly one of the two happens — dropping
   * the scanner in both cases would throw away a live index on every bind.
   */
  markStaleOrDrop(): void {
    if (this.scannerReady) {
      this.scannerStale = true;
    } else {
      this.scanner = null;
    }
  }

  /** Persistent indexes are disabled for the rest of this process's life. */
  disablePersistence(): void {
    this.persistenceDisabled = true;
  }

  private registerBuilt(scanner: ConversationScanner): void {
    if (this.lastBuiltScanner) this.allScanners.delete(this.lastBuiltScanner);
    this.lastBuiltScanner = scanner;
    this.allScanners.add(scanner);
  }

  /** Track a scanner the server built itself so close() still tears it down. */
  track(scanner: ConversationScanner): void {
    this.allScanners.add(scanner);
  }

  /**
   * Adopt the warm-up scanner as the live one, but only if nothing else claimed
   * the slot while the warm-up scan ran.
   */
  adoptIfUnclaimed(scanner: ConversationScanner): boolean {
    // A finished warm-up scan is worth storing whether or not it takes the slot.
    this.persistSearchText(scanner);
    if (this.scannerReady || this.scanner) {
      this.allScanners.delete(scanner);
      return false;
    }
    // Registered like a built one, so the next rescan releases it.
    this.registerBuilt(scanner);
    this.scanner = scanner;
    this.scannerReady = Promise.resolve();
    return true;
  }

  // ─── construction helpers ─────────────────────────────────────────

  buildStatCache(
    previousScanner: ConversationScanner | null,
  ): Map<string, { stat: FileStatEntry; meta: ConversationMeta }> | undefined {
    const all = this.buildStatCacheUnfiltered(previousScanner);
    const cache = this.deps.cache();
    if (!all || !cache) return all;
    const have = cache.getSearchTexts();
    // A hit skips the parse, so an entry with no stored body would be indexed
    // empty. Drop it and let the scanner parse it once (#1311). The same goes for
    // one the search index has no current document for.
    for (const [path, { stat, meta }] of all)
      if (!have.has(meta.id) || cache.searchIndex.needs(meta, stat)) all.delete(path);
    return all.size > 0 ? all : undefined;
  }

  private buildStatCacheUnfiltered(
    previousScanner: ConversationScanner | null,
  ): Map<string, { stat: FileStatEntry; meta: ConversationMeta }> | undefined {
    const cache = this.deps.cache();
    if (!cache) return undefined;
    // The scanner looks statCache entries up by its own ConversationMeta
    // .filePath, which is native-separator. Cache rows are canonical. So every
    // join below compares canonical forms, but the returned map is always keyed
    // native — otherwise the scanner misses every entry on Windows and silently
    // re-parses every conversation on each rescan.
    if (!previousScanner) {
      const persisted = cache.getScannerStatCache();
      if (persisted.size === 0) return undefined;
      const nativeKeyed = new Map<string, { stat: FileStatEntry; meta: ConversationMeta }>();
      for (const [canonicalPath, entry] of persisted) {
        nativeKeyed.set(toNativeFilePath(canonicalPath), entry);
      }
      return nativeKeyed;
    }
    const dbStats = cache.getFileStats();
    if (dbStats.size === 0) return undefined;
    const statCache = joinStatCacheByNativePath(
      previousScanner.getMetadataCache().values(),
      dbStats,
    );
    return statCache.size > 0 ? statCache : undefined;
  }

  // Returns the provider + roots fragment to spread into every scan()/search() call.
  // Empty *Roots disables that provider (safe no-op per scanner contract).
  codexScanOpts() {
    return {
      providers: [
        CLAUDE_CODE_PROVIDER,
        CODEX_CLI_PROVIDER,
        CURSOR_PROVIDER,
        COPILOT_PROVIDER,
        GROK_BUILD_PROVIDER,
      ],
      codexRoots: this.deps.codexRoots,
      cursorRoots: this.deps.cursorRoots,
      copilotRoots: this.deps.copilotRoots ?? [],
      grokRoots: this.deps.grokRoots ?? [],
    };
  }

  newScanner(options?: ConstructorParameters<typeof ConversationScanner>[0]): ConversationScanner {
    const index = this.deps.cache()?.searchIndex;
    const scanner = new ConversationScanner({
      ...(options ?? (this.persistenceDisabled ? { persistent: false } : {})),
      ...(index ? { onSearchDocument: index.enqueue.bind(index) } : {}),
    });
    if (index) this.finishIndexing.set(scanner, index.beginScan());
    // A stat-cache hit skips the parse and reads the body from the scanner's own
    // map, which a new scanner starts without (#1311). Seed it from the persisted copy.
    const texts = this.deps.cache()?.getSearchTexts();
    if (texts?.size) scanner.seedSearchContents(texts);
    return scanner;
  }

  /** Persist a finished scan's search bodies so the next boot can seed them. */
  persistSearchText(scanner: ConversationScanner): void {
    this.finishIndexing.get(scanner)?.();
    try {
      // A seeded body outlives its transcript in the scanner's map, so store only
      // what this scan found; otherwise deleted text is never removed.
      const found = new Set([...scanner.getMetadataCache().values()].map((m) => m.id));
      const texts = [...scanner.exportSearchContents()].filter(([id]) => found.has(id));
      this.deps.cache()?.replaceSearchTexts(new Map(texts));
    } catch {
      // Best effort: a failed write only costs body search after the next restart.
    }
  }

  /**
   * The projects dirs disk discovery should walk — the single source of truth
   * for "where do this server's JSONLs live", mirroring the warm-up watcher
   * (see listen()). Derived from the enabled scanProfiles' configDirs, or the
   * real ~/.claude/projects when no profiles are configured. An all-disabled
   * profile set intentionally yields [] (nothing to discover), matching the
   * watcher — it does NOT fall back to home in that case.
   */
  projectsDirs(): string[] {
    const profiles = this.deps.scanProfiles;
    if (profiles && profiles.length > 0) {
      return profiles.filter((p) => p.enabled).map((p) => join(p.configDir, "projects"));
    }
    return [defaultClaudeProjectsDir()];
  }

  // ─── staleness ────────────────────────────────────────────────────

  // Drain the stale set and disarm the flag together. The caller owns the
  // returned paths: clearing before the refresh means events that land DURING
  // it re-arm the flag and get their own pass instead of being swallowed.
  takeStaleFiles(): string[] {
    const paths = [...this.stalePaths];
    this.stalePaths.clear();
    this.scannerStale = false;
    return paths;
  }

  // Search reads the index, not the scanner, so nothing else applies the files a
  // directory event named: do it here, once the scan that is already running (or
  // the one that failed) is out of the way. Search must not wait for that scan.
  async refreshForSearch(): Promise<void> {
    const scanner = this.scanner;
    const ready = this.scannerReady;
    if (!scanner || this.stalePaths.size === 0) return;
    const pending = Symbol("pending");
    // A settled promise wins this race and a running one loses it. A failed scan
    // rejects here, and its paths stay for whoever builds the next scanner.
    const settled = await Promise.race([ready, Promise.resolve(pending)]).then(
      (value) => value !== pending,
      () => false,
    );
    if (!settled || scanner !== this.scanner) return;
    await this.refreshStaleFiles(scanner, this.takeStaleFiles());
    this.deps.cache()?.searchIndex.flushNow();
  }

  // Reconcile exactly the JSONLs a directory event named. Failures are logged
  // and swallowed per file: one unreadable transcript must not abort the
  // others, and the file simply stays on its previous snapshot until the next
  // event — the same outcome the full rescan gave on a parse failure.
  async refreshStaleFiles(
    scanner: ConversationScanner,
    paths: string[],
  ): Promise<ConversationMeta[]> {
    const metas = await Promise.all(
      paths.map((filePath) =>
        // Post-write, not read: a directory event IS the notification that the
        // file changed, so this must never be throttled out or satisfied by a
        // parse that started before the event. Routing it through the same
        // coordinator as the other writers is also what keeps the scanner's
        // internal refreshFile coalescing from quietly serving one of them a
        // pre-write parse.
        this.refreshFileAfterWrite(scanner, filePath)
          .then((result) => result.meta)
          .catch((err) => {
            this.log.warn("scanner.refreshFile: failed", {
              event: "scanner.refresh_failed",
              filePath,
              trigger: "directory-event",
              err,
            });
            return null;
          }),
      ),
    );
    return metas.filter((m): m is ConversationMeta => m !== null);
  }

  // True when the JSONL on disk is meaningfully newer than the scanned
  // snapshot's last-activity timestamp — i.e. the file grew after the scan.
  isConversationSnapshotStale(conv: Conversation): boolean {
    if (!conv.filePath) return false;
    let mtimeMs: number | null = null;
    try {
      mtimeMs = statSync(conv.filePath).mtimeMs;
    } catch {
      // Stat failed (file moved/deleted mid-flight) — don't force a re-scan.
      return false;
    }
    return isScannedSnapshotStale(conv.timestamp, mtimeMs);
  }

  /**
   * Read-path refresh: throttled and coalesced, for a caller that would rather
   * serve the current snapshot than pay a parse.
   *
   *  - a pass already reading the file → await it ("joined");
   *  - a pass that fulfilled within REFRESH_TTL_MS → skip ("skipped"), so N
   *    stacked detail requests on a live, actively-appended file cost one
   *    parse per window rather than one each;
   *  - otherwise parse ("refreshed").
   *
   * Deliberately NOT content-aware: skipping only when the file is unchanged
   * would defeat the throttle exactly where it earns its keep, since a live
   * rollout changes on every append.
   */
  refreshFileForRead(scanner: ConversationScanner, filePath: string): Promise<RefreshResult> {
    const key = canonicalizeFilePath(filePath);
    const state = this.refreshStateFor(scanner, key, filePath);
    if (state.active) return withOutcome("joined", state.active);
    if (state.completedAt > 0 && Date.now() - state.completedAt < REFRESH_TTL_MS) {
      return Promise.resolve({ outcome: "skipped", meta: null });
    }
    return withOutcome("refreshed", this.startRefreshPass(state, key));
  }

  /**
   * Post-write refresh, for a caller that knows the file just changed (the
   * end of an agent turn, a user's input, a directory event).
   *
   * The guarantee: when the returned promise fulfils, a parse that STARTED
   * after this call has completed. It cannot be thrown away by the read
   * throttle, and it cannot be satisfied by an older parse — completion of a
   * parse that began before the write is no proof it observed the write, and
   * the scanner would hand exactly that parse to a direct caller.
   *
   * So: no pass running → parse now; a pass running → wait for a follow-up
   * that starts when it settles. Every post-write request arriving during a
   * pass shares that one follow-up, so a burst costs one extra parse, not one
   * per caller. Requests that arrive after the follow-up has STARTED are not
   * covered by it and get the next one.
   *
   * What it does not promise: that the writer's bytes have reached disk. This
   * is "everything visible in the file when this was called is indexed", not
   * a flush protocol — a waiting_input signal is not proof of a flush.
   */
  refreshFileAfterWrite(scanner: ConversationScanner, filePath: string): Promise<RefreshResult> {
    const key = canonicalizeFilePath(filePath);
    const state = this.refreshStateFor(scanner, key, filePath);
    if (!state.active) return withOutcome("refreshed", this.startRefreshPass(state, key));
    if (state.queued) return withOutcome("joined", state.queued.promise);
    return withOutcome("refreshed", this.queueRefreshPass(state).promise);
  }

  // The state for this file, rebuilt from scratch when the scanner it recorded
  // work against is no longer the one being asked about. Any post-write pass
  // the discarded state still owed is re-armed against the new scanner rather
  // than left hanging: its callers asked for their write to be indexed, and
  // the index that matters now is the new instance's.
  private refreshStateFor(
    scanner: ConversationScanner,
    key: string,
    filePath: string,
  ): RefreshState {
    const previous = this.refreshState.get(key);
    if (previous && previous.scanner === scanner) return previous;
    const state: RefreshState = {
      scanner,
      filePath,
      active: null,
      completedAt: 0,
      queued: null,
    };
    this.refreshState.set(key, state);
    const orphaned = previous?.queued;
    if (orphaned) {
      previous.queued = null;
      orphaned.settle(this.startRefreshPass(state, key));
    }
    return state;
  }

  private startRefreshPass(state: RefreshState, key: string): RefreshPass {
    const pass: RefreshPass = state.scanner.refreshFile(state.filePath).then(
      (meta) => {
        try {
          if (meta) {
            this.deps.cache()?.upsertFromScannerMeta([meta] as any[]);
            // Keep the stored body current too, or a restart reads this file's stale text.
            const body = state.scanner.getSearchContent(meta.id);
            if (body !== undefined) this.deps.cache()?.upsertSearchText(meta.id, body);
          } else {
            this.deps.cache()?.searchIndex.remove(state.filePath);
            this.deps.cache()?.reconcileClassification(state.filePath);
          }
        } catch (err) {
          this.log.warn("Failed to cache refreshed conversation classification", { err });
        }
        this.finishRefreshPass(state, key, pass, true);
        return meta;
      },
      (err) => {
        this.finishRefreshPass(state, key, pass, false);
        throw err;
      },
    );
    state.active = pass;
    return pass;
  }

  private queueRefreshPass(state: RefreshState): NonNullable<RefreshState["queued"]> {
    let settle!: (pass: RefreshPass) => void;
    // Resolving with a promise adopts it, rejection included, so a queued
    // caller sees exactly what its covering pass saw.
    const promise = new Promise<ConversationMeta | null>((resolve) => {
      settle = resolve;
    });
    state.queued = { promise, settle };
    return state.queued;
  }

  private finishRefreshPass(
    state: RefreshState,
    key: string,
    pass: RefreshPass,
    fulfilled: boolean,
  ): void {
    // A pass whose state was replaced (or superseded) must not resurrect it or
    // clobber the newer one's bookkeeping.
    if (this.refreshState.get(key) !== state || state.active !== pass) return;
    state.active = null;
    if (fulfilled) state.completedAt = Date.now();
    const queued = state.queued;
    if (!queued) {
      if (this.scanner && state.scanner !== this.scanner) this.refreshState.delete(key);
      return;
    }
    state.queued = null;
    // Started synchronously with the settle — not through a microtask hop —
    // so nothing can slip into the gap and open a second parallel parse, and
    // so a rejected pass still gets its follow-up attempted exactly once.
    queued.settle(this.startRefreshPass(state, key));
  }

  // An entry holds its scanner, and with it that scanner's whole index, so an
  // idle entry for any scanner but the live one has to go (#1348). Busy entries
  // stay, and finishRefreshPass drops them when their last pass settles.
  private dropSupersededRefreshState(): void {
    for (const [key, state] of this.refreshState) {
      if (state.scanner !== this.scanner && !state.active) this.refreshState.delete(key);
    }
  }

  // Let every outstanding pass finish before the scanners it indexes into are
  // closed. Rounds, because a queued pass only starts once its predecessor
  // settles; capped, because a caller appending during shutdown must not be
  // able to hold close() open indefinitely.
  private async drainRefreshPasses(): Promise<void> {
    for (let round = 0; round < 4; round++) {
      const outstanding: Promise<unknown>[] = [];
      for (const state of this.refreshState.values()) {
        if (state.active) outstanding.push(state.active.catch(() => undefined));
        if (state.queued) outstanding.push(state.queued.promise.catch(() => undefined));
      }
      if (outstanding.length === 0) break;
      await Promise.all(outstanding);
    }
    this.refreshState.clear();
  }

  // ─── scanner acquisition ──────────────────────────────────────────

  // skipStaleRescan: when an indexed scanner already exists, return it directly
  // even if scannerStale is set, leaving the flag untouched so the next
  // list-level call still rescans. The single-conversation detail path passes
  // this — its per-file refreshFile (in findConversationByUuid) already
  // reconciles the one conversation being requested, so paying a full-tree
  // rescan just because some OTHER file changed is the stall this avoids.
  async get(skipStaleRescan = false): Promise<ConversationScanner> {
    // Detail path (#368): never block on an in-flight scan. The live scanner is
    // kept readable across full rescans (shadow-and-swap in rescanForRefresh);
    // mid-rebuild the previous generation is still correct for conversations
    // that existed before the rescan started.
    if (skipStaleRescan && this.scanner) {
      return this.scanner;
    }
    if (this.scannerReady) {
      await this.scannerReady;
      // onConversationChanged may have nulled this.scanner while we awaited —
      // if so, fall through and create a fresh one.
      if (this.scanner) {
        if (skipStaleRescan) return this.scanner;
        // If file events arrived while the scan was running, reconcile now
        // rather than serving a stale result — but per file, not by discarding
        // the instance. refreshFile() re-indexes exactly the named JSONL and
        // touches only that file's conversationLRU keys, so an append to one
        // conversation can no longer evict every other conversation's parsed
        // snapshot. Paths are drained first so events arriving during the
        // refresh re-arm the flag and get their own pass.
        if (this.scannerStale) {
          const paths = this.takeStaleFiles();
          // Armed with no paths ("stale, source unknown"): fall back to the
          // full rebuild, which is what the flag meant before it carried
          // identity.
          if (paths.length === 0) {
            this.scanner = null;
            this.scannerReady = null;
            return this.get();
          }
          await this.refreshStaleFiles(this.scanner, paths);
          return this.scanner ?? this.get();
        }
        return this.scanner;
      }
    }
    this.takeStaleFiles();
    const statCache = this.buildStatCache(this.scanner);
    // Scanner 0.9.4 reads statCache only in non-persistent scans, and the
    // streamer never serves from the scanner's persistent index. Letting the
    // no-statCache case fall through to the persistent default made an empty
    // cache import rows for files deleted long ago (#876).
    this.scanner = this.newScanner({ persistent: false });
    this.registerBuilt(this.scanner);
    this.scannerReady = this.scanner.scan({
      ...(this.deps.scanProfiles ? { profiles: this.deps.scanProfiles } : {}),
      ...this.codexScanOpts(),
      ...(statCache ? { statCache } : {}),
    });
    try {
      await this.scannerReady;
      this.persistSearchText(this.scanner);
    } catch (err) {
      // Don't memoize the rejection — a stored rejected promise would make
      // every future request replay this error instantly instead of retrying.
      this.scanner = null;
      this.scannerReady = null;
      throw err;
    }
    // Capture before returning — onConversationChanged could null this.scanner
    // in the microtask between the await and the return.
    const scanner = this.scanner;
    if (!scanner) return this.get();
    this.dropSupersededRefreshState();
    return scanner;
  }

  async getFresh(): Promise<ConversationScanner> {
    this.scanner = null;
    this.scannerReady = null;
    return this.get();
  }

  // refresh=1's scan: build a SHADOW scanner with fullRescan:true, then swap
  // it in atomically. The escape hatch bypasses the scanner's dir-mtime
  // discovery gate (an explicit user pull-to-refresh is exactly the "don't
  // trust the gate, check disk for real" signal).
  //
  // Scanning in place would clear the non-persistent scanner's metadataCache
  // at start, so a concurrent detail fetch that skipped the await would 404 a
  // conversation that exists — and one that awaited would pay the full scan's
  // wall clock (#368). Shadow-and-swap keeps this.scanner readable as the
  // previous generation for the whole rebuild.
  async rescanForRefresh(
    onProgress?: (scanned: number, total: number) => void,
  ): Promise<ConversationScanner> {
    // Let any in-flight scan finish first so we don't run two scans on the same
    // index concurrently.
    if (this.scannerReady) await this.scannerReady;
    // A full rescan supersedes any pending staleness, per-file paths included.
    this.takeStaleFiles();
    const previous = this.scanner;
    const statCache = this.buildStatCache(previous);
    const shadow = this.newScanner({ persistent: false });
    this.registerBuilt(shadow);
    this.scannerReady = shadow.scan({
      ...(this.deps.scanProfiles ? { profiles: this.deps.scanProfiles } : {}),
      ...this.codexScanOpts(),
      fullRescan: true,
      ...(statCache ? { statCache } : {}),
      ...(onProgress ? { onProgress } : {}),
    });
    try {
      await this.scannerReady;
    } catch (err) {
      // Leave this.scanner as the previous generation; clear the failed promise
      // so the next caller retries rather than replaying the rejection.
      this.scannerReady = null;
      throw err;
    }
    this.persistSearchText(shadow);
    this.scanner = shadow;
    this.dropSupersededRefreshState();
    return shadow;
  }

  // ─── cache ↔ disk reconcile ───────────────────────────────────────

  /**
   * Full-glob scan + cache upsert/delete reconcile. Used by ?refresh=1 and by
   * the automatic freshness path when the directory watcher marked the scanner
   * stale or shouldRefreshProjectsFromHdd detected disk drift.
   */
  async reconcileFromDisk(
    onProgress?: (scanned: number, total: number) => void,
    opts: { changedOnly?: boolean } = {},
  ): Promise<void> {
    const cache = this.deps.cache();
    if (!cache) return;
    // No warm-up gate here: the caller decides. The cold-start path wraps this
    // in withWarmup (nothing to serve, so 503 while building is correct); the
    // routine background path must NOT gate, or every JSONL append flips the
    // server into SERVER_WARMING_UP and the client flickers.
    const scanner = await this.rescanForRefresh(onProgress);
    const metas = [...scanner.getMetadataCache().values()];
    try {
      cache.upsertFromScannerMeta(
        (opts.changedOnly ? this.changedSinceCached(cache, metas) : metas) as any[],
      );
      // Additions/updates are always safe. But while a cache-integrity alert
      // is pending, freeze the removal half — reconcileDeletions must not
      // drop rows until a human resolves the alert.
      if (!this.deps.cacheMonitor()?.pending) {
        // Canonical, because reconcileDeletions compares against
        // conversation_meta.file_path while the scanner's filePath is native.
        cache.reconcileDeletions(canonicalLivePathSet(metas));
      }
      const projectsRepo = this.deps.projectsRepo();
      const conversationsRepo = this.deps.conversationsRepo();
      const cacheMetadataRepo = this.deps.cacheMetadataRepo();
      if (projectsRepo && conversationsRepo && cacheMetadataRepo) {
        refreshConversationCache({
          cache,
          projectsRepo,
          conversationsRepo,
          cacheMetadataRepo,
        });
      } else if (cacheMetadataRepo) {
        setCacheMetadata(
          cacheMetadataRepo,
          "conversations_last_indexed_at",
          new Date().toISOString(),
        );
      }
    } catch (err) {
      this.log.warn(
        `refresh reconcile failed: ${err instanceof Error ? err.message : String(err)}`,
        { event: "conversations.reconcile_failed" },
      );
    }
  }

  // The awaited reconcile behind ?refresh=1. A client that reconnects retries it,
  // so five of them overlapped on prod (2026-11-15: 92-152 s each, against 8 s
  // alone) and starved the event loop until the phone's E2EE context broke.
  // Callers arriving while one runs share its result; its progress frames go to
  // every client through the WS broadcast, so a joiner's callback is not needed.
  reconcileExplicit(onProgress?: (scanned: number, total: number) => void): Promise<void> {
    if (!this.explicitReconcileInFlight) {
      this.explicitReconcileInFlight = this.reconcileFromDisk(onProgress).finally(() => {
        this.explicitReconcileInFlight = null;
      });
    }
    return this.explicitReconcileInFlight;
  }

  // The background reconcile's write set: transcripts with no cached row, or
  // whose mtime/size moved since the row was written. Upserting every meta put
  // the whole corpus through one synchronous SQLite transaction each time a
  // single new JSONL appeared — 44 s for 2368 rows on a loaded host, with the
  // event loop held for all of it. An agent transcript the filter hides never
  // gets a row, so it would read as new on every pass; its verdict is already
  // memoized against its stat, and asking for it is what keeps those files out.
  // An explicit ?refresh=1 still writes everything; that is the escape hatch
  // for a row that is stale behind an unchanged stat.
  private changedSinceCached(cache: ConversationCache, metas: ConversationMeta[]) {
    const cached = cache.getFileStats();
    return metas.filter((m) => {
      const known = cached.get(canonicalizeFilePath(m.filePath));
      if (!known) return !cache.isAgentFileFiltered(m.filePath);
      try {
        const s = statSync(m.filePath);
        return s.mtimeMs !== known.mtimeMs || s.size !== known.size;
      } catch {
        return true;
      }
    });
  }

  // Reconcile the cache from disk without blocking the caller. Single-flighted
  // so a burst of list polls during active session writes shares one rescan
  // rather than queueing a full rescan each; tracked so close() awaits the
  // in-flight cache write before shutting the DB.
  startBackgroundReconcile(mode: ConversationReconcileMode = "full"): void {
    if (this.reconcileInFlight) return;
    if (mode === "full") {
      const now = Date.now();
      if (now - this.lastAutoFullReconcileAt < ScannerManager.AUTO_FULL_RECONCILE_COOLDOWN_MS) {
        return;
      }
      this.lastAutoFullReconcileAt = now;
    }
    const paths = mode === "files" ? this.takeStaleFiles() : [];
    const task = (
      paths.length > 0
        ? this.reconcileStaleFilesFromDisk(paths)
        : this.reconcileFromDisk(undefined, { changedOnly: true })
    ).finally(() => {
      this.reconcileInFlight = null;
    });
    this.reconcileInFlight = task;
    this.deps.trackCacheWrite(task);
  }

  // "files": a directory event named specific JSONLs, so refresh only those.
  // "full": disk drifted in ways a per-file refresh can't see (a project dir
  // appeared, rows vanished), so walk the tree. Order matters — the staleness
  // check short-circuits first so the HDD freshness probe stays off the hot
  // poll path, exactly as it did when this returned a boolean.
  reconcileMode(): ConversationReconcileMode | null {
    if (!this.deps.cache()) return null;
    if (this.scannerStale) return "files";
    const conversationsRepo = this.deps.conversationsRepo();
    const cacheMetadataRepo = this.deps.cacheMetadataRepo();
    if (!conversationsRepo || !cacheMetadataRepo) return null;
    return shouldRefreshProjectsFromHdd(conversationsRepo, cacheMetadataRepo, {
      projectsDirs: this.projectsDirs(),
    })
      ? "full"
      : null;
  }

  // The per-file half of reconcileFromDisk: re-index just the changed JSONLs
  // and upsert their rows. No reconcileDeletions here — that needs the whole
  // live-path set, and deletions already have their own path (onFileDeleted ->
  // invalidateByFilePath). New projects still arrive via the HDD-freshness
  // "full" mode.
  async reconcileStaleFilesFromDisk(paths: string[]): Promise<void> {
    const cache = this.deps.cache();
    if (!cache) return;
    const scanner = await this.get(true);
    const metas = await this.refreshStaleFiles(scanner, paths);
    if (metas.length === 0) return;
    try {
      cache.upsertFromScannerMeta(metas as any[]);
    } catch (err) {
      this.log.warn(
        `stale-file reconcile failed: ${err instanceof Error ? err.message : String(err)}`,
        { event: "conversations.reconcile_failed" },
      );
    }
  }

  /**
   * Re-index a parent's sub-agent transcripts the cache is behind on. The
   * `?parent=` list reads the cache only, and a new `subagents/` dir gets no
   * watch once the box is at the fs.watch ceiling (EMFILE), so without this
   * the children of a running parent showed up ~75 s late and their
   * `subagentActive` flapped false mid-run (measured 2026-10-29, 8 children).
   * Claude keeps them in `<parent>/subagents/`, Cursor beside the parent file;
   * Codex children live elsewhere and still wait for the watcher.
   */
  async refreshSubagentsOf(parentFilePath: string): Promise<void> {
    const cache = this.deps.cache();
    if (!cache) return;
    const dirs = [
      join(parentFilePath.replace(/\.jsonl$/, ""), "subagents"),
      join(dirname(parentFilePath), "subagents"),
    ];
    const paths = dirs.flatMap((dir) => {
      try {
        return readdirSync(dir)
          .filter((f) => f.endsWith(".jsonl"))
          .map((f) => join(dir, f));
      } catch {
        return [];
      }
    });
    if (paths.length === 0) return;
    const stale = paths.filter((p) => {
      const known = cache.getFileStat(canonicalizeFilePath(p));
      if (!known) return !cache.isAgentFileFiltered(p);
      try {
        const s = statSync(p);
        return s.mtimeMs !== known.mtimeMs || s.size !== known.size;
      } catch {
        return false;
      }
    });
    if (stale.length > 0) await this.reconcileStaleFilesFromDisk(stale);
  }

  // ─── teardown ─────────────────────────────────────────────────────

  async close(): Promise<void> {
    this.markStaleDebounced.cancel();
    await this.drainRefreshPasses();
    await Promise.all([...this.allScanners].map((s) => s.close()));
    this.allScanners.clear();
    this.scanner = null;
  }
}
