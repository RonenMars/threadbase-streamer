import {
  applyIncludeFilter,
  applyPagination,
  applyProjectFilter,
  applySort,
  type Conversation,
  type ConversationMeta,
  generateMatches,
  type SearchMatch,
  type SortOrder,
  search,
} from "@threadbase-sh/scanner";
import { createReadStream, existsSync, readdirSync, statSync } from "fs";
import type { IncomingMessage, ServerResponse } from "http";
import { basename, dirname, join } from "path";
import { createInterface } from "readline";
import type { AgentTurn } from "../../agent/conversation-writer";
import { ConversationCache } from "../../conversation-cache";
import { own } from "../../e2ee/protocol";
import type { LiveSessionManager } from "../../live-session-manager";
import type { Logger } from "../../logger";
import {
  CLAUDE_CODE_PROVIDER,
  CODEX_CLI_PROVIDER,
  canonicalizeProviderName,
  coerceProviderForRunner,
  isProviderResumable,
} from "../../providers";
import type { ScannerManager, ScanProfile } from "../../scanner-manager";
import { readClaudeBackgroundAgents } from "../../services/conversations/backgroundAgents";
import { classifyConversationFile } from "../../services/conversations/classification";
import {
  findSearchTarget,
  type SearchableMessage,
} from "../../services/conversations/findSearchTarget";
import {
  type InheritedHistory,
  resolveInheritedHistory,
} from "../../services/conversations/inheritedHistory";
import { readSubagentInfo } from "../../services/conversations/subagentInfo";
import { deriveProjectChatTitle } from "../../services/projectChats/deriveProjectChatTitle";
import { parseFtsSnippet, type SearchHit } from "../../services/search/search-index";
import {
  applyFilters,
  MAX_QUERY_LENGTH,
  type ParsedSearchQuery,
  paginate,
  parseSearchQuery,
  SearchQueryError,
} from "../../services/search/searchQuery";
import type { ClientMessageIds } from "../../services/sessions/clientMessageIds";
import type { SessionStore } from "../../session-store";
import { TRANSCRIPT_WATCH_DEADLINE_MS } from "../../session-watchers";
import type { ManagedSession, SearchEngine, ServerWarmupState } from "../../types";
import { canonicalizeProjectPath } from "../../utils/canonicalizeProjectPath";
import { toolResultText } from "../../utils/claudeShapedLine";
import {
  classifyCodexLine,
  isCodexInjectedContext,
  isCodexRolloutLine,
  isLeadingInjectedContext,
} from "../../utils/codexConversationLine";
import { computeConversationEtag } from "../../utils/conversationEtag";
import { readMuseConversation } from "../../utils/museConversationLine";
import { resolveProjectRoot } from "../../utils/resolveProjectRoot";
import { createScanProgressThrottle } from "../../utils/scanProgressThrottle";
import type { WSHub } from "../../ws-hub";
import {
  BodyTooLargeError,
  boolQueryParam,
  boundedIntParam,
  classifyResumability,
  includeQueryParam,
  intParam,
  json,
  readBody,
  warmingTag,
} from "./http-helpers";

// Search filters are applied after the scanner returns, so we ask it for more
// than one page. The multiplier bounds the common case; SEARCH_MAX_SCAN caps a
// broad query so it cannot pull an unbounded result set into memory.
const SEARCH_OVERFETCH = 4;
const SEARCH_MAX_SCAN = 1000;

// Ceiling on the `max_bytes` page budget. The number a client asks for is its
// own business — this only stops a typo'd extra zero from turning into a
// multi-hundred-MB response. Above the largest conversation observed locally
// (22.8 MB), so it clamps mistakes rather than legitimate requests.
const MAX_BYTES_CEILING = 32 * 1024 * 1024;

interface SnakeConversationMeta {
  profile_id?: string;
  project_name?: string;
  session_name?: string;
  project_path?: string;
  file_path?: string;
  last_updated_at?: string;
  message_count?: number;
}

/**
 * The conversation detail `meta` predates the camelCase wire and names the same
 * concepts differently from `SessionResponse` (`profile_id` vs `account`,
 * `last_updated_at` vs `lastActivityAt`, ...). Released mobile builds read the
 * snake_case keys, so those stay; the camelCase names ride alongside so a
 * client can read one field set from either endpoint.
 */
/** `ownership`/`processLiveness` for a conversation an outside process is running; nothing otherwise. */
/**
 * True for a Codex rollout on disk that has no chat message yet (only
 * session_meta, instructions and injected context). Stops at the first message,
 * so a long rollout costs one read of its head. Classifies at index 0 because
 * "no message counted yet" is exactly the scanner's leading-turn bound.
 */
async function codexRolloutHasNoMessageYet(filePath: string): Promise<boolean> {
  if (!existsSync(filePath)) return false;
  const rl = createInterface({ input: createReadStream(filePath, "utf8"), crlfDelay: Infinity });
  let seen = 0;
  try {
    for await (const line of rl) {
      if (!line) continue;
      if (seen === 0 && !isCodexRolloutLine(line)) return false;
      if (classifyCodexLine(line, 0).kind === "message") return false;
      seen++;
    }
    return seen > 0;
  } finally {
    rl.close();
  }
}

const SUBAGENT_TITLE_MAX = 200;

/** A sub-agent's title is its whole prompt, which was most of a 100-row response. */
function listTitle(isSubagent: boolean | null | undefined, title: string): string {
  if (!isSubagent || title.length <= SUBAGENT_TITLE_MAX) return title;
  // By code point, so an emoji at the cut is not split in half.
  const chars = [...title];
  if (chars.length <= SUBAGENT_TITLE_MAX) return title;
  return `${chars.slice(0, SUBAGENT_TITLE_MAX - 1).join("")}…`;
}

function externalTag(external: Set<string>, id: string) {
  return external.has(id)
    ? { ownership: "external" as const, processLiveness: "alive" as const }
    : {};
}

function withCamelMetaAliases<T extends SnakeConversationMeta>(meta: T) {
  return {
    ...meta,
    account: meta.profile_id,
    projectName: meta.project_name,
    sessionName: meta.session_name,
    projectPath: meta.project_path,
    filePath: meta.file_path,
    lastActivityAt: meta.last_updated_at,
    messageCount: meta.message_count,
  };
}

/**
 * Everything ConversationHandlers reads from the server. Collaborators
 * constructed once in the server constructor are passed by reference; anything
 * bound later (the cache opens during listen() and is rebound by the integrity
 * monitor's reset-and-rescan) or swapped by tests (`log`) is a thunk, for the
 * same reason ApiDeps passes `cache: () => ConversationCache | null`.
 *
 * The warm-up gate, the cache-write tracker and the three conversation-id
 * resolvers stay late-bound calls back into the server rather than moved code:
 * they read state (`activeWarmups`, `inFlightCacheWrites`, `sessionFileMap`)
 * that spans well beyond conversations.
 */
export type ConversationHandlersDeps = {
  /** Ids clients sent with their input, by transcript uuid (clientMessageIds.ts). */
  clientMessageIds?: ClientMessageIds;
  includeSubagentSessions?: () => boolean;
  /** `search_engine` in server.yaml; absent means `auto`. */
  searchEngine?: () => SearchEngine;
  scannerManager: ScannerManager;
  sessionStore: SessionStore;
  ptyManager: LiveSessionManager;
  wsHub: WSHub;
  scanProfiles: ScanProfile[] | undefined;
  cache: () => ConversationCache | null;
  log: () => Logger;
  /** `serveCached`: the read may answer from cache.db during the startup scan. */
  rejectIfWarmingUp: (res: ServerResponse, serveCached?: "conversations" | "sessions") => boolean;
  /** The warm-up in progress, read after the gate let a request through (so: partial). */
  warmupState?: () => ServerWarmupState | null;
  withWarmup: <T>(state: ServerWarmupState, operation: () => Promise<T>) => Promise<T>;
  trackCacheWrite: (task: Promise<unknown>) => void;
  resolveConversationLookupId: (uuid: string) => string;
  findLiveSessionFilePath: (uuid: string) => string | null;
  isBoundConversationLive: (boundId: string) => boolean;
  attachSubagentTail?: (filePath: string) => void;
  /** A sub-agent was just reported as running, so its finish must be pushed. */
  onActiveSubagent?: (parentId: string) => void;
  /** A multi-agent session's turns; empty for every other id. */
  readAgentTurns?: (id: string) => Promise<AgentTurn[]>;
  /** The flow the conversation's latest multi-agent run used, if it had one. */
  latestFlow?: (conversationId: string) => { name: string; version: string | null } | null;
  /** Refreshes the discovered-process list (TTL-cached, single-flight). */
  refreshDiscovery?: () => Promise<unknown>;
};

/**
 * The conversation read surface: listing, counting, project summaries, the
 * single-conversation detail fetch (pagination + ETag + stale-while-revalidate)
 * and search — plus the JSONL/cwd resolvers the resume and adopt paths share.
 *
 * Extracted from StreamerServer so conversation work stops editing the server
 * file (see docs/plans/2026-07-12-server-ts-split.md, PR 4). State stays on the
 * server: this class only reads it through `deps`.
 */
export class ConversationHandlers {
  private publicScannerMeta(
    meta: ConversationMeta,
    include?: "all" | "conversations" | "subagents",
  ): ConversationMeta | null {
    // A cached row for an agent file is never created (upsertFromScannerMeta
    // skips it), so the `row` branch below can't hide it — an uncached id
    // reads as visible. Search and the no-cache list fallback build results
    // straight from the scanner, bypassing that cache gate entirely, so the
    // agent filter has to be checked here instead.
    if (this.cache?.isAgentFileFiltered(meta.filePath)) return null;
    const id = this.cache?.getIdByFilePath(meta.filePath);
    const row = id ? this.cache?.getMetaById(id) : null;
    // A soft-deleted row answers 404, so it must not be listed either.
    if (row?.deletedAt) return null;
    if (row) return this.cache?.isVisible(row.id) ? { ...meta, sessionId: row.id } : null;
    try {
      const classification = classifyConversationFile(
        meta.filePath,
        canonicalizeProviderName(meta.provider),
      );
      const showSubagents =
        include === "all" ||
        include === "subagents" ||
        (this.deps.includeSubagentSessions?.() ?? false);
      if (!classification.hasMessages || (classification.isSubagent && !showSubagents)) return null;
      return {
        ...meta,
        sessionId:
          classification.isSubagent || classification.provider === CODEX_CLI_PROVIDER
            ? classification.id
            : meta.sessionId,
      };
    } catch {
      return meta;
    }
  }
  async isExcludedSubagent(id: string): Promise<boolean> {
    if (this.deps.includeSubagentSessions?.() ?? this.cache?.includeSubagentSessions ?? false)
      return false;
    const lookupId = this.deps.resolveConversationLookupId(id);
    if (this.sessionStore.getManaged(id)?.isSubagent) return true;
    const meta = this.cache?.getMetaById(lookupId);
    if (meta?.isSubagent != null) return meta.isSubagent;
    const filePath = meta?.filePath ?? (await this.locateJsonlPath(id, lookupId));
    if (!filePath) return false;
    try {
      const classification = this.cache
        ? this.cache.reconcileClassification(filePath)
        : classifyConversationFile(filePath, meta?.provider);
      return classification?.isSubagent ?? false;
    } catch {
      return false;
    }
  }
  constructor(private deps: ConversationHandlersDeps) {}

  private get scannerManager(): ScannerManager {
    return this.deps.scannerManager;
  }

  private get sessionStore(): SessionStore {
    return this.deps.sessionStore;
  }

  private get ptyManager(): LiveSessionManager {
    return this.deps.ptyManager;
  }

  private get wsHub(): WSHub {
    return this.deps.wsHub;
  }

  private get scanProfiles(): ScanProfile[] | undefined {
    return this.deps.scanProfiles;
  }

  private get cache(): ConversationCache | null {
    return this.deps.cache();
  }

  private get log(): Logger {
    return this.deps.log();
  }

  private listFilters(url: URL) {
    return {
      project: url.searchParams.get("project") ?? undefined,
      provider: url.searchParams.get("provider") ?? undefined,
      include: includeQueryParam(url),
      parent: url.searchParams.get("parent") || undefined,
      isImportedFromClaude: boolQueryParam(url, "isImportedFromClaude"),
      isImportedFromCodex: boolQueryParam(url, "isImportedFromCodex"),
      isImportedFromCursor: boolQueryParam(url, "isImportedFromCursor"),
    };
  }

  private importFlags(c: {
    isImportedFromClaude?: boolean;
    isImportedFromCodex?: boolean;
    isImportedFromCursor?: boolean;
  }) {
    return {
      isImportedFromClaude: c.isImportedFromClaude === true,
      isImportedFromCodex: c.isImportedFromCodex === true,
      isImportedFromCursor: c.isImportedFromCursor === true,
    };
  }

  private matchesImportFilters(
    meta: ConversationMeta,
    filters: ReturnType<ConversationHandlers["listFilters"]>,
  ): boolean {
    if (
      filters.isImportedFromClaude !== undefined &&
      Boolean(meta.isImportedFromClaude) !== filters.isImportedFromClaude
    ) {
      return false;
    }
    if (
      filters.isImportedFromCodex !== undefined &&
      Boolean(meta.isImportedFromCodex) !== filters.isImportedFromCodex
    ) {
      return false;
    }
    if (
      filters.isImportedFromCursor !== undefined &&
      Boolean(meta.isImportedFromCursor) !== filters.isImportedFromCursor
    ) {
      return false;
    }
    return true;
  }

  /**
   * Conversation ids an agent outside the streamer is running right now.
   * Discovery is TTL-cached, so asking per request is cheap; a failure is
   * logged by discovery itself and leaves the rows untagged, never errors.
   */
  /** Optional-called: handler tests build this class with minimal session-store fakes. */
  private externalProcesses() {
    return this.deps.sessionStore?.externalProcesses?.() ?? [];
  }

  /** `externalTag` plus the status of a managed session running the conversation. */
  private liveTag(external: Set<string>, id: string) {
    const liveSessionStatus = this.deps.sessionStore?.liveManagedStatus?.(id);
    return { ...externalTag(external, id), ...(liveSessionStatus && { liveSessionStatus }) };
  }

  private async externalConversationIds(waitForDiscovery = true): Promise<Set<string>> {
    // The single-conversation view must not wait on a cold process scan (slow on
    // Windows, and the #368 latency test fails on it): refresh in the background
    // and tag from whatever the last scan saw.
    const refresh = Promise.resolve(this.deps.refreshDiscovery?.()).catch(() => {
      // untagged is the safe fallback
    });
    if (waitForDiscovery) await refresh;
    const ids = new Set<string>();
    for (const d of this.externalProcesses()) {
      if (d.conversationId) ids.add(d.conversationId);
    }
    return ids;
  }

  async handleListConversations(url: URL, res: ServerResponse): Promise<void> {
    if (this.deps.rejectIfWarmingUp(res, "conversations")) return;
    // Non-null only when the gate let this through during the startup scan.
    const warming = this.deps.warmupState?.() ?? null;
    const external = await this.externalConversationIds();

    const limit = boundedIntParam(url, "limit", 50, 1, 500);
    const offset = boundedIntParam(url, "offset", 0, 0, Number.MAX_SAFE_INTEGER);
    const sort = (url.searchParams.get("sort") ?? "recent") as SortOrder;
    const filters = this.listFilters(url);
    const bustCache = url.searchParams.get("refresh") === "1";

    // Reconcile (not wipe): fullRescan bypasses the scanner dir-mtime gate, then
    // upsert what exists and drop rows whose files are gone. Triggered by
    // explicit ?refresh=1, directory-watcher scannerStale, or HDD freshness drift.
    //
    // Never block the response on a routine reconcile. A full rescan takes
    // seconds on a large history, and active sessions trip scannerStale on
    // every JSONL append — so awaiting here stalls the list on every write.
    // Serve what is cached now and revalidate on disk in the background; the
    // next poll sees the fresh data (stale-while-revalidate). Block only when
    // there is nothing to serve (cold cache) or the caller asked for fresh data
    // explicitly with ?refresh=1.
    // Never while the startup scan runs: it is the reconcile, and a second scan
    // beside it doubles the work this answer exists to avoid waiting for.
    const reconcileMode = warming ? null : this.scannerManager.reconcileMode();
    if (this.cache && ((bustCache && !warming) || reconcileMode)) {
      const warm = this.cache.listConversations({ limit: 0, offset: 0 }).total > 0;
      if (warm && !bustCache) {
        this.scannerManager.startBackgroundReconcile(reconcileMode ?? "full");
      } else {
        // Cold cache or explicit refresh: await the rescan. Emit throttled
        // scan_progress so the client renders a live progress bar during the
        // wait instead of a frozen one; the routine background path above stays
        // silent (no onProgress) so normal-use polls never flicker a bar.
        const shouldEmitProgress = createScanProgressThrottle();
        const rescan = () =>
          this.scannerManager.reconcileExplicit((scanned, total) => {
            if (shouldEmitProgress(scanned, total)) {
              this.wsHub.broadcast({ type: "scan_progress", scanned, total });
            }
          });
        // Gate with the warm-up state only when the cache is cold: there is
        // nothing to serve, so the client shows the one-time "building history"
        // screen instead of an empty list. The gate is server-wide, so raising
        // it for an explicit refresh on a warm cache would 503 every other gated
        // route (e.g. /api/sessions) for the length of the rescan.
        if (warm) await rescan();
        else await this.deps.withWarmup("conversation_refresh", rescan);
      }
    }

    // A running parent's children may have no watch (fs.watch ceiling), so
    // read its sub-agent folder before answering instead of waiting on one.
    const parentPath = filters.parent
      ? this.cache?.getMetaById(this.deps.resolveConversationLookupId(filters.parent))?.filePath
      : undefined;
    if (parentPath && !warming) {
      try {
        await this.scannerManager.refreshSubagentsOf(parentPath);
      } catch (err) {
        this.log.warn("conversations.subagent_refresh_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (this.cache) {
      const { conversations, total } = this.cache.listConversations({
        ...filters,
        limit,
        offset,
      });
      const subagentInfo = await Promise.all(
        conversations.map((c) =>
          c.isSubagent ? readSubagentInfo(c.filePath, c.lastActivity) : undefined,
        ),
      );
      // A sub-agent's parent is often on another page, so a client grouping
      // children under it cannot name the group from rows it has loaded.
      const parentTitle = (id: string | null | undefined) => {
        const parent = id ? this.cache?.getMetaById(id) : null;
        return parent
          ? deriveProjectChatTitle({
              title: parent.title,
              projectName: parent.projectName,
              projectPath: parent.projectPath,
              id: parent.id,
            })
          : undefined;
      };
      const parentProjectPath = (id: string | null | undefined) =>
        id ? (this.cache?.getMetaById(id)?.projectPath ?? undefined) : undefined;
      // Its subagents/ dir may get no watch events, so tail active children here.
      if (parentPath) {
        conversations.forEach((c, i) => {
          if (subagentInfo[i]?.subagentActive) this.deps.attachSubagentTail?.(c.filePath);
        });
      }
      conversations.forEach((c, i) => {
        if (subagentInfo[i]?.subagentActive && c.parentConversationId)
          this.deps.onActiveSubagent?.(c.parentConversationId);
      });
      const adapted = conversations.map((c, i) => ({
        id: c.id,
        isSubagent: c.isSubagent,
        parentConversationId: c.parentConversationId,
        ...(c.isSubagent
          ? {
              parentTitle: parentTitle(c.parentConversationId),
              parentProjectPath: parentProjectPath(c.parentConversationId),
            }
          : {}),
        ...subagentInfo[i],
        title: listTitle(
          c.isSubagent,
          deriveProjectChatTitle({
            title: c.title,
            projectName: c.projectName,
            projectPath: c.projectPath,
            id: c.id,
          }),
        ),
        sessionName: undefined as string | undefined,
        filePath: c.filePath,
        projectPath: c.projectPath,
        branch: c.branch ?? undefined,
        account: c.account ?? undefined,
        preview: c.preview ?? undefined,
        messageCount: c.messageCount,
        lastActivity: c.lastActivity,
        lastActivityAt: c.lastActivity,
        firstMessage: c.firstMessage ? (JSON.parse(c.firstMessage) as unknown) : undefined,
        lastMessage: c.lastMessage ? (JSON.parse(c.lastMessage) as unknown) : undefined,
        model: c.model ?? undefined,
        provider: canonicalizeProviderName(c.provider) ?? c.provider ?? CLAUDE_CODE_PROVIDER,
        ...this.importFlags(c),
        teamName: c.teamName,
        ...this.liveTag(external, c.id),
      }));
      json(res, 200, {
        conversations: adapted,
        hasMore: offset + limit < total,
        offset,
        total,
        ...warmingTag(warming),
      });
      return;
    }

    const scanner = await this.scannerManager.get();
    let metas = [...scanner.getMetadataCache().values()];
    const include = filters.include ?? "conversations";
    metas = metas.flatMap((meta) => this.publicScannerMeta(meta, include) ?? []);
    metas = applyIncludeFilter(metas, include);
    if (filters.project) metas = applyProjectFilter(metas, filters.project);
    if (filters.provider) {
      const wanted = canonicalizeProviderName(filters.provider) ?? filters.provider;
      metas = metas.filter(
        (m) =>
          (canonicalizeProviderName(m.provider) ?? m.provider ?? CLAUDE_CODE_PROVIDER) === wanted,
      );
    }
    metas = metas.filter((m) => this.matchesImportFilters(m, filters));
    metas = applySort(metas, sort);
    const total = metas.length;
    const page = applyPagination(metas, limit, offset);

    const adapted = (page.items as ConversationMeta[]).map((c) => {
      const id =
        c.sessionId ||
        c.id
          .split("/")
          .pop()
          ?.replace(/\.jsonl$/, "") ||
        c.id;
      return {
        id,
        isSubagent: c.isSubagent,
        parentConversationId: c.parentSessionId ?? undefined,
        title: listTitle(
          c.isSubagent,
          deriveProjectChatTitle({
            title: c.sessionName,
            projectName: c.projectName,
            projectPath: c.projectPath,
            id,
          }),
        ),
        sessionName: c.sessionName || undefined,
        filePath: c.filePath,
        projectPath: c.projectPath,
        branch: c.gitBranch ?? undefined,
        account: c.account,
        preview: c.preview || undefined,
        messageCount: c.messageCount,
        lastActivity: c.timestamp,
        lastActivityAt: c.timestamp,
        firstMessage: c.firstMessage ?? undefined,
        lastMessage: c.lastMessage ?? undefined,
        model: c.model ?? undefined,
        provider: canonicalizeProviderName(c.provider) ?? c.provider ?? CLAUDE_CODE_PROVIDER,
        ...this.importFlags(c),
        teamName: c.teamName ?? null,
        ...this.liveTag(external, id),
      };
    });
    json(res, 200, { conversations: adapted, hasMore: offset + limit < total, offset, total });
  }

  async handleConversationsCount(url: URL, res: ServerResponse): Promise<void> {
    if (this.deps.rejectIfWarmingUp(res, "conversations")) return;
    const warming = this.deps.warmupState?.() ?? null;

    const filters = this.listFilters(url);
    const bustCache = url.searchParams.get("refresh") === "1";

    // refresh=1 historically forced a full synchronous scan() to recount from
    // disk. On a cold/empty index that scan walks every JSONL and blocks ~16s,
    // tripping mobile's request timeout into a false "unreachable". Mirror the
    // detail path's skipStaleRescan stance: serve the indexed/cached total
    // immediately and reconcile from disk in the BACKGROUND so the count stays
    // fast regardless of refresh.
    if (this.cache) {
      const { total } = this.cache.listConversations({
        ...filters,
        limit: 0,
        offset: 0,
      });
      json(res, 200, { total, ...warmingTag(warming) });
      if (bustCache && !warming) this.refreshCountInBackground();
      return;
    }

    const scanner = await this.scannerManager.get(true);
    let metas = [...scanner.getMetadataCache().values()];
    const include = filters.include ?? "conversations";
    metas = metas.flatMap((meta) => this.publicScannerMeta(meta, include) ?? []);
    metas = applyIncludeFilter(metas, include);
    if (filters.project) metas = applyProjectFilter(metas, filters.project);
    if (filters.provider) {
      const wanted = canonicalizeProviderName(filters.provider) ?? filters.provider;
      metas = metas.filter(
        (m) =>
          (canonicalizeProviderName(m.provider) ?? m.provider ?? CLAUDE_CODE_PROVIDER) === wanted,
      );
    }
    metas = metas.filter((m) => this.matchesImportFilters(m, filters));
    json(res, 200, { total: metas.length });
  }

  // Fire-and-forget full rescan that reconciles the SQLite cache from disk so a
  // later count reflects new/removed conversations. Never awaited by the request
  // path — refresh=1 returns the cached total synchronously and this catches up.
  private refreshCountInBackground(): void {
    // Gate only a cold cache, as handleListConversations does: the gate is
    // server-wide, and a warm cache has data every other route can serve.
    const warm = (this.cache?.listConversations({ limit: 0, offset: 0 }).total ?? 0) > 0;
    const rescan = async () => {
      try {
        const scanner = await this.scannerManager.getFresh();
        if (this.cache) {
          this.cache.upsertFromScannerMeta([...scanner.getMetadataCache().values()] as any[]);
        }
      } catch (err) {
        this.log.warn(
          `Background count refresh failed: ${err instanceof Error ? err.message : String(err)}`,
          { event: "count.refresh_failed" },
        );
      }
    };
    // Tracked so close() awaits this scan→cache-write before closing cache.db.
    this.deps.trackCacheWrite(
      warm ? rescan() : this.deps.withWarmup("conversation_refresh", rescan),
    );
  }

  handleGetRecentSessions(url: URL, res: ServerResponse): void {
    if (this.deps.rejectIfWarmingUp(res, "conversations")) return;
    const limit = boundedIntParam(url, "limit", 20, 1, 100);
    if (!this.cache) {
      json(res, 200, { sessions: [], total: 0 });
      return;
    }
    const { conversations } = this.cache.listConversations({ limit, offset: 0 });
    // Items here are conversation cache rows, not live sessions in SessionStore.
    // The `type` discriminator lets mobile route taps through /api/sessions/resume
    // (which spawns a fresh PTY) instead of GET /api/sessions/:id (which 404s).
    const sessions = conversations.map((c) => ({
      type: "conversation" as const,
      id: c.id,
      isSubagent: c.isSubagent,
      parentConversationId: c.parentConversationId,
      status: "idle" as const,
      ownership: "historical" as const,
      ptyAttached: false,
      projectId: c.projectId ?? undefined,
      projectPath: c.projectPath ?? "",
      projectName: c.projectName ?? "",
      branch: c.branch ?? undefined,
      lastOutput: "",
      elapsedMs: 0,
      promptCount: c.messageCount,
      startedAt: c.lastActivity,
      lastActivityAt: c.lastActivity,
    }));
    json(res, 200, {
      sessions,
      total: sessions.length,
      ...warmingTag(this.deps.warmupState?.() ?? null),
    });
  }

  handleGetPopularProjects(url: URL, res: ServerResponse): void {
    const limit = boundedIntParam(url, "limit", 20, 1, 100);
    if (!this.cache) {
      json(res, 200, { projects: [], total: 0 });
      return;
    }
    const projects = this.cache.getPopularProjects(limit);
    json(res, 200, { projects, total: projects.length });
  }

  async handleGetProjectSummaries(url: URL, res: ServerResponse): Promise<void> {
    if (this.deps.rejectIfWarmingUp(res, "conversations")) return;
    const limit = boundedIntParam(url, "limit", 200, 1, 500);
    const offset = boundedIntParam(url, "offset", 0, 0, Number.MAX_SAFE_INTEGER);
    if (!this.cache) {
      // Deliberately not an empty 200: without the cache /api/conversations
      // falls back to the scanner and still returns rows, so "no projects"
      // would be a lie mobile draws an empty group tree from.
      json(res, 503, {
        error: "Conversation cache unavailable",
        code: "CACHE_UNAVAILABLE",
      });
      return;
    }
    const { projects, total } = this.cache.listProjectSummaries({ limit, offset });
    await this.externalConversationIds();
    const live = new Map<string, number>();
    for (const d of this.externalProcesses()) {
      // Count under the same key the summary groups by, so a worktree's live agent lands on its project.
      const key =
        resolveProjectRoot(d.projectPath)?.projectRoot ?? canonicalizeProjectPath(d.projectPath);
      live.set(key, (live.get(key) ?? 0) + 1);
    }
    const tagged = projects.map((p) => ({
      ...p,
      liveExternalCount: live.get(canonicalizeProjectPath(p.path)) ?? 0,
    }));
    json(res, 200, {
      projects: tagged,
      total,
      offset,
      hasMore: offset + projects.length < total,
      ...warmingTag(this.deps.warmupState?.() ?? null),
    });
  }

  findJsonlPath(uuid: string): string | null {
    const filename = `${uuid}.jsonl`;
    for (const projectsDir of this.scannerManager.projectsDirs()) {
      if (!existsSync(projectsDir)) continue;
      for (const dir of readdirSync(projectsDir)) {
        const fp = join(projectsDir, dir, filename);
        if (existsSync(fp)) return fp;
        const projectDir = join(projectsDir, dir);
        try {
          for (const sub of readdirSync(projectDir)) {
            const subagentPath = join(projectDir, sub, "subagents", filename);
            if (existsSync(subagentPath)) return subagentPath;
          }
        } catch {
          // Not a directory or no access
        }
      }
    }
    return null;
  }

  /**
   * Resolve a conversation id to a JSONL path, in order of authority.
   *
   * `findJsonlPath` alone answers 64.0% of this machine's 961 conversations and
   * 0 of 343 Codex ones — it reconstructs `<projectsDir>/<dir>/<uuid>.jsonl`,
   * which is Claude Code's layout, and a Codex rollout is
   * `rollout-<ts>-<uuid>.jsonl` under a date path, so that walk cannot match one
   * by construction.
   *
   * That made the cache row the ONLY rung a Codex conversation could use, which
   * is why the scanner-index rung exists: measured 2026-09-04, 3 of the 50 ids
   * `GET /api/conversations` was serving 404'd here — every one a Codex rollout
   * present on disk, listed from the scanner index, with no cache row left. The
   * ladder's old "99.7%, only the file-is-gone case remains" held only while
   * every Codex row still had its cache entry.
   */
  async locateJsonlPath(uuid: string, lookupId: string): Promise<string | null> {
    // A live PTY owns its file; nothing on disk is more current.
    const live =
      this.deps.findLiveSessionFilePath(uuid) ?? this.deps.findLiveSessionFilePath(lookupId);
    if (live) return live;

    // The path the cache already recorded. Verified rather than trusted: 49 of
    // 961 rows on one machine pointed at a subagent transcript OF the
    // conversation instead of the conversation, so trusting this outright would
    // serve a 56-message sidechain as a 1307-message conversation.
    const cached = this.cache?.getMetaById(lookupId)?.filePath;
    if (cached && (await this.isJsonlPathFor(cached, lookupId))) return cached;

    // The scanner's own metadata index — literally the source the conversation
    // LIST reads (`getMetadataCache()`, used at handleListConversations). Without
    // this rung the list and the detail disagree: the list offers an id whose
    // parsed snapshot `getConversation` never built, and neither the cache row
    // (dropped) nor the Claude-layout walk (wrong shape) can name its file. Same
    // verification as the cached path; reading `current` never triggers a scan.
    const indexed = this.scannerManager.current?.getMetadataCache().get(lookupId)?.filePath;
    if (indexed && (await this.isJsonlPathFor(indexed, lookupId))) return indexed;

    // Codex and Cursor index keys are file paths (`ConversationMeta.id`), while
    // the client looks up the session uuid. The map above misses that spelling;
    // sessionId lookup is how the scanner itself resolves `getConversation(uuid)`.
    const bySession =
      this.scannerManager.current?.getConversationsBySessionId?.(lookupId)?.[0]?.filePath;
    if (bySession && (await this.isJsonlPathFor(bySession, lookupId))) return bySession;

    // Claude-layout directory walk, kept as the self-heal for ids the cache
    // never learned about — and for the 49 above, where it happens to be right.
    return this.findJsonlPath(lookupId);
  }

  /**
   * Does `filePath` actually hold the conversation `requestedId` names?
   *
   * The filename settles it for every JSONL provider: Claude writes
   * `<uuid>.jsonl` (or `agent-<agentId>.jsonl`), Codex writes
   * `rollout-<ts>-<uuid>.jsonl`, Cursor writes `<runId>.jsonl` under
   * `agent-transcripts/`.
   * Only when the name says nothing do we open the file — and there the naive
   * rule is wrong, because **a Claude subagent transcript carries the PARENT's
   * `sessionId`**. Matching on `sessionId` alone therefore verifies exactly the
   * file this check exists to reject, so a sidechain is refused outright unless
   * it was asked for by its own `agent-<agentId>` name, which the filename
   * branch above already covers.
   */
  async isJsonlPathFor(filePath: string, requestedId: string): Promise<boolean> {
    if (!existsSync(filePath)) return false;
    const stem = basename(filePath).replace(/\.jsonl$/, "");
    if (stem === requestedId || stem.includes(requestedId)) return true;
    // Grok 1.x leftover: `$GROK_HOME/sessions/<cwd>/<id>/updates.jsonl`.
    // The stem is always `updates`; the session id is the parent directory.
    if (stem.toLowerCase() === "updates" && basename(dirname(filePath)) === requestedId) {
      return true;
    }

    const first = await this.readFirstJsonlEntry(filePath);
    if (!first || first.isSidechain === true) return false;
    return first.sessionId === requestedId;
  }

  /** First parseable JSONL line, for identity checks. Null on an empty or unreadable file. */
  async readFirstJsonlEntry(
    filePath: string,
  ): Promise<{ sessionId?: string; isSidechain?: boolean } | null> {
    return new Promise((resolve) => {
      const rl = createInterface({ input: createReadStream(filePath), crlfDelay: Infinity });
      let done = false;
      rl.on("line", (line) => {
        if (done) return;
        try {
          const entry = JSON.parse(line);
          done = true;
          rl.close();
          resolve(entry as { sessionId?: string; isSidechain?: boolean });
        } catch {
          // skip malformed lines
        }
      });
      rl.on("close", () => {
        if (!done) resolve(null);
      });
      rl.on("error", () => resolve(null));
    });
  }

  async readCwdFromJsonl(filePath: string): Promise<string | null> {
    return new Promise((resolve) => {
      const rl = createInterface({ input: createReadStream(filePath), crlfDelay: Infinity });
      let found = false;
      rl.on("line", (line) => {
        if (found) return;
        try {
          const entry = JSON.parse(line);
          if (entry.cwd) {
            found = true;
            rl.close();
            resolve(entry.cwd as string);
          }
        } catch {
          // skip malformed lines
        }
      });
      rl.on("close", () => {
        if (!found) resolve(null);
      });
      rl.on("error", () => resolve(null));
    });
  }

  async findConversationByUuid(uuid: string): Promise<Conversation | null> {
    const lookupId = this.deps.resolveConversationLookupId(uuid);

    // The scanner does not index Muse, so its log is read directly.
    const muse = await readMuseConversation(lookupId);
    if (muse) return muse;

    // Cold-start fast path: until the warm-up scan has populated this.scannerManager.current
    // (this.scannerManager.ready is null), do NOT trigger a full scan to answer a
    // single-conversation request — that scan walks every JSONL on disk and is
    // the 20s+ stall that makes mobile abort. Resolve the file directly
    // (findJsonlPath is an O(project-dirs) walk) and parse just that one file.
    // The warm-up scan keeps running in the background; once it adopts the
    // scanner, subsequent requests use the indexed hot path below.
    if (!this.scannerManager.ready && !this.scanProfiles) {
      const filePath = await this.locateJsonlPath(uuid, lookupId);
      if (filePath) {
        const account = this.cache?.getMetaById(lookupId)?.account ?? undefined;
        const coldScanner = this.scannerManager.current ?? this.scannerManager.newScanner();
        const page = await coldScanner.parseSingleFilePage(filePath, account, {
          limit: Number.MAX_SAFE_INTEGER,
        });
        if (page) return page.conversation;
      }
      // No JSONL on disk (or unparseable). Return null WITHOUT triggering a
      // full scan — confirming not-found is not worth the 20s stall. The
      // caller's cache-tail fallback / 404 self-heal handles it.
      return null;
    }

    // Use the existing indexed scanner without honoring the global scannerStale
    // full-rescan: the per-file refreshFile below reconciles the one
    // conversation we care about, so a sibling file changing must not stall this
    // single-conversation request behind a full-tree rescan.
    const scanner = await this.scannerManager.get(true);
    const row = this.cache?.getMetaById(lookupId);
    if (row?.isSubagent && row.filePath) {
      const page = await scanner.parseSingleFilePage(row.filePath, row.account ?? undefined, {
        limit: Number.MAX_SAFE_INTEGER,
      });
      return page?.conversation ? { ...page.conversation, sessionId: lookupId } : null;
    }
    // A Claude sub-agent transcript carries its parent's sessionId, and the
    // scanner resolves an id to the newest file with that sessionId, so a parent
    // looked up by id can come back as one of its children. The cache row names
    // the conversation's own file.
    const fromIndex =
      (row?.filePath ? await scanner.getConversation(row.filePath) : null) ??
      (await scanner.getConversation(lookupId));
    if (fromIndex) {
      // Live-session bypass: a conversation with a live PTY is exactly the case
      // that stalls — its mtime is always newer than the snapshot, so the stale
      // check below would refresh on every request. Serve the current snapshot
      // with no stale-check and no refresh. The live client is on WS receiving
      // conversation_event lines; the (TTL-throttled) turn-end refresh advances
      // the snapshot server-side; mobile refetches once on the running →
      // not-running transition, which is the reconcile point.
      // Codex: PTY is keyed by the placeholder session id, while the scanner
      // indexes the bound rollout UUID — check both.
      if (
        this.ptyManager.hasSession(uuid) ||
        this.ptyManager.hasSession(lookupId) ||
        this.deps.isBoundConversationLive(lookupId)
      ) {
        // Codex live sessions: the scanner LRU snapshot is often frozen at bind
        // time (mtime always looks "live", so SWR never refreshes). Re-parse the
        // watched rollout so REST history includes turns written after bind.
        // Claude keeps the cheap bypass — its offset index + WS seq path stay fresh.
        const livePath =
          this.deps.findLiveSessionFilePath(uuid) ??
          this.deps.findLiveSessionFilePath(lookupId) ??
          fromIndex.filePath ??
          null;
        const isCodexLive =
          this.deps.isBoundConversationLive(lookupId) ||
          this.sessionStore.getManaged(uuid)?.provider === CODEX_CLI_PROVIDER;
        if (isCodexLive && livePath) {
          try {
            const account =
              this.cache?.getMetaById(lookupId)?.account ??
              (fromIndex as { account?: string }).account ??
              undefined;
            const page = await scanner.parseSingleFilePage(livePath, account, {
              limit: Number.MAX_SAFE_INTEGER,
            });
            if (page?.conversation) return page.conversation;
          } catch (err) {
            this.log.warn("codex.live_reparse_failed", {
              event: "codex.live_reparse_failed",
              conversationId: lookupId,
              filePath: livePath,
              err,
            });
          }
        }
        return fromIndex;
      }
      // The scanner memoizes both its metadata index and parsed conversations
      // for the server's lifetime. A conversation that grows after the initial
      // scan (the chokidar watcher keeps the SQLite cache fresh, but never the
      // scanner) keeps serving the startup snapshot here — so the detail/info
      // view shows a stale message count + last activity that disagrees with
      // the list view and with what --resume actually replays.
      //
      // Stale-while-revalidate: since a snapshot already exists, respond from it
      // immediately and refresh the one file's indexes in the background
      // (single-flighted + TTL-throttled via refreshFileForRead, tracked so
      // close() awaits it). The next request after the refresh settles sees the
      // fresh data. Only a conversation with NO snapshot pays the parse
      // synchronously (the getConversation-null fallthrough below), so a cold
      // thundering herd costs one parse, not N.
      if (fromIndex.filePath && this.scannerManager.isConversationSnapshotStale(fromIndex)) {
        const filePath = fromIndex.filePath;
        this.deps.trackCacheWrite(
          this.scannerManager.refreshFileForRead(scanner, filePath).catch((err: unknown) => {
            this.log.warn("scanner.refreshFile: failed", {
              event: "scanner.refresh_failed",
              conversationId: uuid,
              filePath,
              trigger: "detail-swr",
              err,
            });
          }),
        );
      }
      return fromIndex;
    }

    if (this.scanProfiles) return null;

    const filePath = await this.locateJsonlPath(uuid, lookupId);
    if (!filePath) return null;

    // Mid-full-rescan (or any in-flight scannerReady): do NOT discard the live
    // scanner and kick a competing getScanner() — that races the shadow rebuild
    // in rescanForRefresh. Parse just this one file the same way the cold-start
    // path does (#368).
    if (this.scannerManager.ready) {
      const account = this.cache?.getMetaById(lookupId)?.account ?? undefined;
      const singleFileScanner = this.scannerManager.current ?? this.scannerManager.newScanner();
      try {
        const page = await singleFileScanner.parseSingleFilePage(filePath, account, {
          limit: Number.MAX_SAFE_INTEGER,
        });
        if (page?.conversation) return page.conversation;
      } catch (err) {
        this.log.warn("detail.single_file_parse_failed", {
          event: "detail.single_file_parse_failed",
          conversationId: lookupId,
          filePath,
          err,
        });
      }
      return null;
    }

    this.scannerManager.invalidate();
    const freshScanner = await this.scannerManager.get();
    return freshScanner.getConversation(lookupId);
  }

  /**
   * A bounded page of a conversation, for a paged tail or backward request
   * (#505). Reads `msg_limit` messages through the scanner instead of parsing
   * the whole conversation into memory to slice it, and carries the meta the
   * response needs, so no full read happens at all.
   *
   * Returns null — and the caller takes the full-read path — whenever the
   * bounded read is not the right answer: a cold scanner (the warm-up scan has
   * not adopted one yet), a sub-agent transcript (parsed whole on purpose), a
   * request that needs the total before it can place its window
   * (`after_index`, `anchor_index`), or an id the scanner does not know.
   *
   * The injected-context check is the streamer's own union, so the page counts
   * in the same space `servableFilter` produces for the full read.
   */
  private async readBoundedPage(id: string, url: URL) {
    const scanner = this.scannerManager.current;
    if (!scanner) return null;
    const paged =
      url.searchParams.has("msg_limit") ||
      url.searchParams.has("before_index") ||
      url.searchParams.has("max_bytes");
    if (!paged || url.searchParams.has("anchor_index") || url.searchParams.has("after_index")) {
      return null;
    }
    const lookupId = this.deps.resolveConversationLookupId(id);
    const row = this.cache?.getMetaById(lookupId);
    if (row?.isSubagent) return null;
    // The row names the conversation's own file; an id alone can resolve to a
    // sub-agent child that carries its parent's sessionId.
    const target = row?.filePath ?? lookupId;
    const limit = Math.min(Math.max(intParam(url, "msg_limit", 80), 1), 500);
    const requested = url.searchParams.has("before_index")
      ? intParam(url, "before_index", 0)
      : undefined;
    try {
      const read = (beforeIndex?: number) =>
        scanner.getConversationPage(target, {
          limit,
          beforeIndex,
          isInjectedContext: isCodexInjectedContext,
        });
      const page = await read(requested);
      // The scanner does not clamp a cursor past the end; the full-read path
      // does, so land on the same window.
      if (page && requested != null && requested > page.total) return await read(page.total);
      return page;
    } catch (err) {
      this.log.warn("conversation.bounded_page_failed", {
        event: "conversation.bounded_page_failed",
        conversationId: lookupId,
        err,
      });
      return null;
    }
  }

  /**
   * The 200 body for a session that exists but has written no transcript yet.
   *
   * Same shape as the cache-tail fallback in handleGetConversation, with an
   * empty message list — a client cannot tell "no turns yet" from "a
   * conversation that happens to be empty", which is the point: both are a
   * working session with nothing to show, and neither is an error. There is no
   * `file_path` on purpose; the file does not exist yet.
   */
  private emptyConversationPayload(
    id: string,
    session: Pick<
      ManagedSession,
      "provider" | "projectPath" | "projectName" | "account" | "sessionName" | "startedAt"
    > &
      Partial<Pick<ManagedSession, "lastActivityAt">>,
  ) {
    const provider = coerceProviderForRunner(session.provider);
    const availability = classifyResumability(session.projectPath);
    return {
      meta: withCamelMetaAliases({
        id,
        profile_id: session.account ?? undefined,
        project_name: session.projectName,
        session_name: session.sessionName ?? undefined,
        project_path: session.projectPath,
        last_updated_at: (session.lastActivityAt ?? session.startedAt).toISOString(),
        message_count: 0,
        provider,
        resumable: isProviderResumable(provider, availability.resumable),
        ...(availability.unavailable_reason && {
          unavailable_reason: availability.unavailable_reason,
        }),
      }),
      messages: [] as unknown[],
      message_pagination: {
        total: 0,
        before_index: 0,
        from_index: 0,
        has_more_older: false,
        next_before_index: null,
      },
    };
  }

  /**
   * Is this conversation a Codex rollout?
   *
   * Two callers, both needing the same fact for different reasons: only Codex
   * writes a fork link, and only Codex numbers its offset index in a different
   * space than this handler serves (see the gate in handleGetConversation). A
   * conversation GET is a hot path, so answering from the cache row keeps every
   * Claude request from paying an open+read of a first line that can never
   * contain a link.
   */
  private isCodexConversation(conversationId: string, filePath: string): boolean {
    const provider = this.cache?.getMetaById(
      this.deps.resolveConversationLookupId(conversationId),
    )?.provider;
    if (provider) return provider === CODEX_CLI_PROVIDER;
    // No cache row yet — a rollout bound seconds ago is exactly that case, and
    // it is the one this feature exists for. Fall back to the filename, which
    // is the same signal `isJsonlPathFor` reads: Codex writes
    // `rollout-<ts>-<uuid>.jsonl`, Claude writes `<uuid>.jsonl`.
    return basename(filePath).startsWith("rollout-");
  }

  /**
   * A multi-agent transcript in the shape the paging path serves. `filePath` is
   * empty so the offset index, which parses provider JSONL, is never consulted.
   */
  private agentConversation(id: string, turns: AgentTurn[]): Conversation {
    const session = this.sessionStore.getManaged(id);
    const messages = turns.map((turn) => ({
      uuid: `${turn.turnId}-${turn.role}`,
      role: turn.role,
      text: turn.content,
      timestamp: new Date(turn.timestamp).toISOString(),
      ...(turn.failed ? { failed: true } : {}),
    }));
    return {
      id,
      filePath: "",
      account: "",
      projectPath: session?.projectPath ?? "",
      projectName: session?.projectName ?? "",
      sessionName: session?.sessionName ?? "",
      sessionId: id,
      messages: messages as Conversation["messages"],
      fullText: "",
      messageCount: messages.length,
      timestamp: messages[messages.length - 1].timestamp,
    };
  }

  /**
   * The stand-in for a conversation whose own file holds no messages yet but
   * which inherits a history (a fresh fork). Carries the identity fields the
   * response meta needs; `messages` stays empty because the prefix is merged in
   * at the filter step, where the served index space is decided.
   */
  private shellConversationForInherited(
    id: string,
    filePath: string,
    inherited: InheritedHistory,
  ): Conversation & { provider: string } {
    const session =
      this.sessionStore.getManaged(id) ??
      this.sessionStore.listManaged().find((s) => s.boundConversationId === id);
    const meta = this.cache?.getMetaById(id);
    const newest = inherited.messages.at(-1)?.timestamp;
    return {
      id,
      filePath,
      account: session?.account ?? meta?.account ?? "",
      projectPath: session?.projectPath ?? meta?.projectPath ?? "",
      projectName: session?.projectName ?? meta?.projectName ?? "",
      sessionName: session?.sessionName ?? meta?.title ?? "",
      sessionId: id,
      messages: [],
      fullText: "",
      messageCount: 0,
      timestamp: inherited.forkedAt ?? newest ?? new Date().toISOString(),
      provider: CODEX_CLI_PROVIDER,
    };
  }

  async handleGetConversation(
    id: string,
    url: URL,
    res: ServerResponse,
    ifNoneMatch?: string,
  ): Promise<void> {
    // Servable during the startup scan: until it adopts its scanner,
    // findConversationByUuid parses the one located file and starts no scan.
    // With scanProfiles that cold path is off and a lookup would scan.
    if (this.deps.rejectIfWarmingUp(res, this.scanProfiles ? undefined : "conversations")) return;

    // No sub-agent gate here: the list serves a parent's children (?parent=), so
    // opening one by id must work. The gate stays on session controls.
    // Soft-deleted: the JSONL may still be on disk (the scanner would happily
    // find it below), so this has to reject before any of that runs — a
    // cache-row check alone wouldn't stop the scanner fallback from serving
    // deleted content straight off the file.
    if (this.cache?.getMetaById(id)?.deletedAt) {
      json(res, 404, { error: "Conversation not found" });
      return;
    }

    // Try the scanner first (has full content including tool_use blocks).
    // Fall back to the cache tail only when the scanner can't find the file —
    // e.g. a conversation that existed in a previous run but whose JSONL was deleted.
    // A conversation can inherit its opening history from another file — see
    // inheritedHistory.ts. Resolved from the file itself (one line for the
    // common case: not a fork, and cached per path after that), never from our
    // session records, so a fork the user made in their own terminal reads the
    // same as one we started.
    //
    // Resolved before findConversationByUuid, but that order is no longer
    // load-bearing and the next await added here is free to break it. It was:
    // findConversationByUuid fires a stale-while-revalidate refresh in the
    // background, awaiting anything after it hands the event loop over long
    // enough for that refresh to COMPLETE, and a completed refresh used to
    // make the next refresh of the same file inside REFRESH_TTL_MS a no-op —
    // so a caller that appended a turn and asked for a refresh was told
    // "recent enough" and served the pre-append snapshot. The read and
    // post-write paths are separate contracts now (ScannerManager
    // .refreshFileForRead / .refreshFileAfterWrite, #806): a read landing here
    // cannot throttle a writer out.
    // A multi-agent transcript is not a provider JSONL: nothing below can
    // locate or parse it, so it is read first.
    const agentTurns = (await this.deps.readAgentTurns?.(id)) ?? [];
    const agent = agentTurns.length > 0 ? this.agentConversation(id, agentTurns) : null;

    const ownFilePath = agent
      ? null
      : await this.locateJsonlPath(id, this.deps.resolveConversationLookupId(id));
    const inherited =
      ownFilePath && this.isCodexConversation(id, ownFilePath)
        ? await resolveInheritedHistory({
            filePath: ownFilePath,
            locateSource: (sourceId) =>
              this.locateJsonlPath(sourceId, this.deps.resolveConversationLookupId(sourceId)),
          })
        : null;

    // A fork's history spans two files, which one scanner page cannot cover.
    const boundedPage = inherited || agent ? null : await this.readBoundedPage(id, url);
    let conversation: Conversation | null = boundedPage
      ? {
          id,
          filePath: boundedPage.meta.filePath,
          projectPath: boundedPage.meta.projectPath,
          projectName: boundedPage.meta.projectName,
          sessionId: boundedPage.meta.sessionId,
          sessionName: boundedPage.meta.sessionName,
          account: boundedPage.meta.account,
          timestamp: boundedPage.meta.timestamp,
          lastPrompt: boundedPage.meta.lastPrompt,
          turnDurations: boundedPage.turnDurations,
          messages: boundedPage.messages,
          messageCount: boundedPage.total,
          fullText: "",
        }
      : (agent ?? (await this.findConversationByUuid(id)));

    // A fork with no turns of its own has no transcript to find, but it is not
    // an empty conversation — its history is the prefix. Stand in a shell for
    // the scanner's miss so the normal paging path below serves it.
    if (!conversation && inherited && inherited.messages.length > 0 && ownFilePath) {
      conversation = this.shellConversationForInherited(id, ownFilePath, inherited);
    }

    if (!conversation && this.cache) {
      // Only `before_index` indicates the client is paginating backward (asking
      // for messages older than a cursor) — `msg_limit` is just page size and is
      // sent on the first page too. The tail fallback should serve any first-page
      // request when the JSONL is missing, regardless of msg_limit.
      const isFirstLoad = !url.searchParams.has("before_index");
      if (isFirstLoad) {
        const tail = this.cache.getConversationTail(id);
        // A tail row carrying neither text nor content blocks renders as nothing
        // on a client, so serving it is a 200 that paints a blank conversation —
        // worse than the 404, which clients already handle. Builds before the
        // user/assistant role guard in ConversationCache wrote exactly these for
        // Codex rollouts, keying `role` off the envelope type (event_msg /
        // response_item), and the rows survive for any conversation whose file
        // has since stopped changing.
        const usableTail = (tail?.messages ?? []).filter(
          (message) => (message.text ?? "").length > 0 || (message.content?.length ?? 0) > 0,
        );
        if (usableTail.length > 0) {
          const cachedMeta = this.cache.getMetaById(id);
          const cachedProvider = cachedMeta?.provider ?? CLAUDE_CODE_PROVIDER;
          const availability = classifyResumability(cachedMeta?.projectPath);
          const messagesPayload = usableTail.map((m, idx) => ({
            message_index: idx,
            role: m.role,
            timestamp: m.timestamp,
            text: m.text,
            tool_calls: [] as unknown[],
            content: (m.content ?? []).filter((b: any) => b.type !== "text"),
          }));
          json(res, 200, {
            meta: withCamelMetaAliases({
              id,
              profile_id: cachedMeta?.account ?? undefined,
              project_name: cachedMeta?.projectName ?? undefined,
              session_name: cachedMeta?.title ?? undefined,
              project_path: cachedMeta?.projectPath ?? undefined,
              file_path: cachedMeta?.filePath ?? undefined,
              last_updated_at: cachedMeta?.lastActivity ?? undefined,
              message_count: cachedMeta?.messageCount ?? undefined,
              provider: cachedProvider,
              resumable: isProviderResumable(cachedProvider, availability.resumable),
              ...(availability.unavailable_reason && {
                unavailable_reason: availability.unavailable_reason,
              }),
            }),
            messages: messagesPayload,
            message_pagination: {
              // Count what was actually served, not what the tail holds: the
              // filtered rows are gone from the payload, and a total the page
              // cannot account for is what a client reads as "more to load".
              total: usableTail.length,
              before_index: usableTail.length,
              from_index: 0,
              has_more_older: false,
              next_before_index: null,
            },
          });
          return;
        }
      }
    }

    if (!conversation) {
      // A session that has never been given a prompt is an EMPTY conversation,
      // not a missing one. Claude only creates `<sessionId>.jsonl` on the first
      // user turn — measured 0.0s to 86.9s after `pty.ready` on this machine, and
      // never at all if the user opens a session and walks away. 404 here was
      // 62% of every conversation 404 in a three-week production log, and it is
      // what renders "Messages failed to load" on a session that is working fine.
      // `promptCount === 0` is the same "unused start" signal
      // `shouldForgetEmptySession` uses, and it keeps a real deletion honest: a
      // session that HAS sent prompts but has no transcript still 404s.
      // `id` here is what the client requested, which for a bound Codex
      // session is the rollout UUID (`boundConversationId`), not the
      // placeholder PTY id `getManaged` is keyed by — check both.
      const unusedStart =
        this.sessionStore.getManaged(id) ??
        this.sessionStore.listManaged().find((s) => s.boundConversationId === id) ??
        null;
      //
      // `promptCount === 0` alone left a hole exactly one prompt wide. Sending
      // the first prompt is what flips the counter to 1, and it is also what
      // makes Claude create the file — so for the 0.3s-1.7s between the two this
      // endpoint 404'd a session that was working fine. Measured on 4 sessions /
      // 8 of 203 conversation 404s in a 20.5-day log, every one bracketed by
      // `pty.input_write` -> 404 -> `session.jsonl_wired`; mobile refetches
      // messages on submit and lands squarely in that window.
      //
      // So the in-flight case is its own clause: no transcript bound yet
      // (`findLiveSessionFilePath` is the sessionFileMap the wiring writes to),
      // and the session still recently active. Recency is anchored on
      // `lastActivityAt ?? startedAt` — the same "is this session live" reading
      // `session-store.ts` takes — not on `startedAt` alone, because the gap
      // from spawn to first prompt is human think time and ran to 405.7s in
      // production; anchoring on the spawn would leave the hole open for anyone
      // slow to type. Past the watcher's own deadline with nothing on disk it
      // 404s again: that is data loss, and it must not be dressed up as empty.
      //
      // A bound Codex rollout counts as in flight too while it holds no chat
      // message: Codex binds the file when it creates it, and the first chat line
      // lands 0.4-2s later. A bound file that does hold a message and still
      // failed to resolve stays a 404 — that is a reader fault, not a pause.
      const bound = this.deps.findLiveSessionFilePath(id);
      const activeAt = unusedStart?.lastActivityAt ?? unusedStart?.startedAt;
      const transcriptPending =
        activeAt != null &&
        Date.now() - activeAt.getTime() < TRANSCRIPT_WATCH_DEADLINE_MS &&
        (!bound || (await codexRolloutHasNoMessageYet(bound)));
      if (unusedStart && (unusedStart.promptCount === 0 || transcriptPending)) {
        json(res, 200, this.emptyConversationPayload(id, unusedStart));
        return;
      }

      // A process discovered outside the streamer (a Claude bg "spare" the daemon
      // pre-warmed, or a terminal session not yet prompted) is listed by process
      // discovery but is neither managed nor transcribed, so the guard above
      // misses it and it 404'd as "no longer available". Its history is not ours
      // to read, so it is an empty conversation, same as an unprompted managed one.
      const external = this.sessionStore.get(id, new Set());
      if (external?.ownership === "external") {
        json(
          res,
          200,
          this.emptyConversationPayload(id, {
            provider: external.provider,
            projectPath: external.projectPath,
            projectName: external.projectName,
            account: undefined,
            sessionName: undefined,
            startedAt: new Date(external.startedAt),
          }),
        );
        return;
      }

      // Self-heal, but only on PROOF. The row is a ghost when it names a file and
      // that file is gone. Dropping it on an unexplained miss was the bug that
      // made this permanent: for a Codex rollout the cache row is the only rung
      // of locateJsonlPath that can match, so one transient miss deleted the row,
      // the next request could no longer find the file, and `/api/sessions/:id`
      // lost the same row as its own fallback — both endpoints 404ing forever on
      // a conversation still sitting on disk. Invalidate `lookupId`, since that
      // is the id the row is keyed by; `id` may be a Codex placeholder.
      // A partial index cannot say "not found" (nor prove a row a ghost): the
      // scanner-index rungs are empty until the startup scan ends. Retry instead.
      if (this.deps.warmupState?.() && this.deps.rejectIfWarmingUp(res)) return;
      const lookupId = this.deps.resolveConversationLookupId(id);
      const rowPath = this.cache?.getMetaById(lookupId)?.filePath;
      if (rowPath && !existsSync(rowPath)) this.cache?.invalidate(lookupId);

      json(res, 404, { error: "Conversation not found", code: "not_found" });
      return;
    }

    // Compute the conditional-fetch validator from the RESOLVED conversation —
    // findConversationByUuid has already done its staleness refresh above, so
    // these fields reflect the same state the body would. Computing it from a
    // pre-refresh snapshot would let us hand out a 304 against stale data.
    const etagSource = conversation as unknown as {
      filePath: string;
      messageCount: number;
      timestamp: string;
    };
    // Fold the offset index's count into the validator: when the index is
    // fresher than the scanner snapshot (a live/appended file), the ETag must
    // change so a client holding the old tail doesn't get a 304 against grown
    // content. Cheap count lookup, and the window read below now shares it: the
    // index writer applies the same leading-injected-context rule this handler
    // does, so for Codex as well as Claude this count sits in the served space
    // rather than one higher per preamble line.
    //
    // It is still only a validator — it has to CHANGE when the content does, not
    // to be a meaningful message count — and both it and the
    // `etagSource.messageCount` it is maxed against advance on an append, so the
    // tag cannot freeze and hand out a stale 304. Pinned in
    // __tests__/codex-meta-count-etag.test.ts.
    const indexedCount =
      etagSource.filePath && this.cache
        ? this.cache.getIndexedMessageCount(
            ConversationCache.conversationIdForFile(etagSource.filePath),
          )
        : 0;
    const etagMessageCount = Math.max(etagSource.messageCount, indexedCount);
    // The prefix is part of what this response serves, so it has to be part of
    // the validator. Without it a client caches half a conversation under a tag
    // that cannot change when the other half does. The prefix is immutable, so
    // its path and cut are enough — no source mtime needed.
    const external = await this.externalConversationIds(false);
    // Opt-in: `?include=backgroundAgents` (comma-separated tokens). A completion
    // is a queue-operation record, not a message, so it moves neither the
    // message count nor the timestamp above — the file's own (mtime, size) is
    // what tells the validator the answer may have changed. A stat, not a read.
    const wantsBackgroundAgents = (url.searchParams.get("include") ?? "")
      .split(",")
      .includes("backgroundAgents");
    let backgroundAgentsTag = "";
    if (wantsBackgroundAgents) {
      try {
        const st = statSync(etagSource.filePath);
        backgroundAgentsTag = `+bg:${st.mtimeMs}:${st.size}`;
      } catch {
        backgroundAgentsTag = "+bg";
      }
    }
    const etag = computeConversationEtag({
      filePath: `${
        inherited
          ? `${etagSource.filePath}+${inherited.sourceFilePath ?? inherited.sourceId}@${inherited.ordinalExclusive}`
          : etagSource.filePath
      }${external.has(id) ? "+external" : ""}${backgroundAgentsTag}`,
      messageCount: etagMessageCount + (inherited?.messages.length ?? 0),
      timestamp: etagSource.timestamp,
    });

    // Only the first page ("is the conversation as a whole still current?")
    // participates in the freshness check. Older pages are immutable history —
    // a back-page request (before_index set) always returns its 200 body, never
    // a 304, even when the client echoes a matching If-None-Match. Anchored and
    // after-windows also always return 200: their ETag inputs are identical to
    // the tail page's, so honoring If-None-Match here would 304 a client that
    // holds the tail page but is asking for a different window.
    const isFirstPage =
      !url.searchParams.has("before_index") &&
      !url.searchParams.has("anchor_index") &&
      !url.searchParams.has("after_index");
    if (isFirstPage && ifNoneMatch && ifNoneMatch === etag) {
      // No CORS headers here: `corsMiddleware` already set them on this response,
      // and writing `Access-Control-Expose-Headers` again would replace its list.
      res.writeHead(304, { ETag: etag });
      res.end();
      return;
    }

    // Codex writes AGENTS.md / permissions dumps as role:user before any real
    // turn. Drop them from the REST payload so the chat opens as user→agent
    // rather than fake-user→fake-user→agent. Heuristic is Codex-specific text;
    // Claude messages never match.
    //
    // Bounded to the LEADING turn, matching the scanner's own rule. Unbounded, a
    // human who pastes instruction text mid-conversation had their message
    // silently eaten. The bound is also what keeps this list in the same index
    // space as the offset index, which applies the identical rule at write time.
    //
    // The bound is PER FILE, not per served conversation, which is why the two
    // filter() calls below each get their own counter: Codex injects at the head
    // of every rollout, so a fork's own file has its own preamble at ITS index 0
    // even though that message sits at index N of the stitched conversation. The
    // scanner bounds the same way — its accumulator is per file.
    //
    // The counter counts KEPT messages, not array positions. Position was wrong
    // for a head of TWO injected lines — the AGENTS.md dump followed by this
    // server's own argv prompt, measured on 17 of 685 rollouts — because it drops
    // only the first while the scanner's accumulator (`acc.messageCount === 0`)
    // and the offset-index writer both drop the whole leading run. A warm index
    // then served 3 messages under a meta claiming 4, and every message_index
    // moved by one depending on nothing but whether the index was warm.
    const servableFilter = () => {
      let kept = 0;
      return (m: { role: string; text?: string }) => {
        if (isLeadingInjectedContext(kept, m.role, m.text)) return false;
        kept++;
        return true;
      };
    };

    // The inherited prefix is filtered SEPARATELY from the conversation's own
    // messages, not because the result differs — concatenating then filtering
    // gives the same list — but because the boundary between the two halves is
    // only knowable after the filter runs. `through_message_index` names a
    // served index, and injected-context lines are dropped before indices are
    // assigned, so counting the prefix beforehand puts the divider in the wrong
    // place by however many lines the filter removed.
    const inheritedFiltered = inherited ? inherited.messages.filter(servableFilter()) : [];
    // A bounded page is already in the served space and holds only its window.
    const filtered = boundedPage
      ? []
      : [...inheritedFiltered, ...conversation.messages.filter(servableFilter())];
    const total = boundedPage ? boundedPage.total : filtered.length;

    const hasAnchor = url.searchParams.has("anchor_index");
    const hasAfter = url.searchParams.has("after_index");
    const usePaging =
      url.searchParams.has("msg_limit") ||
      url.searchParams.has("before_index") ||
      url.searchParams.has("max_bytes") ||
      hasAnchor ||
      hasAfter;

    let slice = filtered;
    let fromIdx = 0;
    let messagePagination: Record<string, unknown> | undefined;
    // Set to the offset index's total when it served this response, so the meta
    // block can reflect the freshly-indexed count/timestamp instead of the
    // (possibly stale) scanner snapshot.
    let indexTotal: number | null = null;

    if (usePaging) {
      const limit = Math.min(Math.max(intParam(url, "msg_limit", 80), 1), 500);
      let beforeIndex = total;
      let scanLimit = limit;
      let anchorIndex: number | null = null;
      let newerPaging = false;
      // True only when the after_index branch actually ran (before_index takes
      // precedence over after_index, so `hasAfter` alone isn't enough).
      let usedAfterIndex = false;
      if (url.searchParams.has("before_index")) {
        beforeIndex = intParam(url, "before_index", total);
        beforeIndex = Math.min(Math.max(beforeIndex, 0), total);
      } else if (hasAfter) {
        // Newer-direction page: [after_index, after_index + limit). The paged
        // reader is end-anchored, so cap its limit at the window width — a full
        // `limit` near the tail would widen the window backward over rows the
        // client already has (duplicate message_index rows on mobile).
        const from = Math.min(Math.max(intParam(url, "after_index", 0), 0), total);
        beforeIndex = Math.min(total, from + limit);
        scanLimit = beforeIndex - from;
        newerPaging = true;
        usedAfterIndex = true;
      } else if (hasAnchor) {
        // Centered window around the anchor, clamped into [0, total-1] — a
        // stale index from search must still open the conversation, never 400.
        // Near the tail the window widens backward so it stays full-size.
        anchorIndex = Math.min(
          Math.max(intParam(url, "anchor_index", 0), 0),
          Math.max(0, total - 1),
        );
        const from = Math.max(0, anchorIndex - Math.floor(limit / 2));
        beforeIndex = Math.min(total, from + limit);
        newerPaging = true;
      }
      // A plain tail request (no explicit cursor) means "the newest `limit`
      // messages". Its window was derived from the scanner's snapshot `total`,
      // which lags a live, actively-appended file — the exact case the offset
      // index exists to serve. When the index is fresher than the snapshot,
      // anchor the tail on the INDEX's total so newly-appended messages aren't
      // dropped by a stale upper bound.
      const isTailRequest = !url.searchParams.has("before_index") && !hasAfter && !hasAnchor;
      const indexFilePath = (conversation as { filePath?: string }).filePath;
      // Two different reasons used to exclude Codex here (#824); only one is
      // gone.
      //
      // FIXED: the index counted the AGENTS.md / sandbox preamble this handler
      // drops, so a window served a fabricated first turn and shifted every
      // genuine message_index by one. The index writer now applies the same
      // leading-injected-context rule, so both number a file identically, and
      // migration 018 drops the pre-filter rows. Plain Codex rollouts get the
      // fast path back.
      //
      // STILL EXCLUDED: a fork. Its inherited prefix lives in the PARENT's file,
      // and this window only ever covers `indexFilePath` — the fork's own. Taking
      // it discards `filtered`, the one array carrying the prefix, which is how a
      // fork came to serve 2 messages under a meta claiming 6. Agreeing on the
      // space does not help: the prefix is not in this file to be numbered.
      // Serving a fork from the index needs a read that spans both files, which
      // is the split-window read that docs/plans/2026-09-07-inherited-conversation
      // -history.md records as dropped.
      const servesInheritedPrefix = !!inherited;
      if (isTailRequest && !servesInheritedPrefix && !boundedPage && indexFilePath && this.cache) {
        const indexed = this.cache.getIndexedMessageCount(
          ConversationCache.conversationIdForFile(indexFilePath),
        );
        if (indexed > beforeIndex) {
          beforeIndex = indexed;
        }
      }
      const windowStart = Math.max(0, beforeIndex - scanLimit);

      // Offset-index fast path: when the index is warm and matches the file on
      // disk, serve the window straight from SQLite + pread of the exact byte
      // ranges — no scanner, no re-parse. Falls through to the scanner (and
      // enqueues a backfill) on any miss/mismatch so the response is never
      // wrong. Only for the linear paging windows (before/after/tail); the
      // anchored-search window keeps using the scanner's reader.
      const indexWindow =
        scanLimit > 0 &&
        !hasAnchor &&
        !servesInheritedPrefix &&
        !boundedPage &&
        indexFilePath &&
        this.cache
          ? this.cache.readMessageWindow(indexFilePath, windowStart, beforeIndex)
          : null;
      // A bounded read never consults the index window, so its "miss" is the
      // index lagging the scanner's total — the backfill still has to run.
      // An empty window (a client that is already up to date) reads nothing, so
      // it says nothing about the index: a backfill there rebuilt a healthy one
      // from byte 0 on every poll.
      if (
        !servesInheritedPrefix &&
        indexFilePath &&
        this.cache &&
        !hasAnchor &&
        (boundedPage
          ? this.cache.getIndexedMessageCount(
              ConversationCache.conversationIdForFile(indexFilePath),
            ) < total
          : scanLimit > 0 && !indexWindow)
      ) {
        // The one line that separates a fast fetch from a slow one. A miss
        // means this request falls through to the scanner and re-parses the
        // whole file, which is the entire difference between the 34 ms and
        // 2877 ms fetches of the same conversation — and it was invisible in
        // the log, because only the failure case was ever recorded.
        this.log.info(
          `[server] offset-index miss ${id} → scanner fallback`,
          {
            event: "offset_index.miss",
            conversationId: id,
            fromIndex: windowStart,
            toIndex: beforeIndex,
          },
          "pino",
        );
        // Cold/stale index for a file we page linearly → backfill in the
        // background (tracked so close() awaits it) for next time. The current
        // request is served by the scanner path below.
        this.deps.trackCacheWrite(
          this.cache.backfillIndex(indexFilePath, "request-miss").catch((err) => {
            this.log.warn("offset-index.backfill_failed", {
              event: "offset_index.backfill_failed",
              conversationId: id,
              filePath: indexFilePath,
              err,
            });
          }),
        );
      }

      // Only consult the scanner's paged reader when it's already warm. On the
      // cold path `conversation` came from the single-file fast path and holds
      // every message in memory, so slice it locally — calling getScanner()
      // here would trigger the full scan the fast path exists to avoid. Pass
      // skipStaleRescan: this is the same single-conversation detail path, whose
      // refreshFile already reconciled the one file we page here, so a sibling
      // file's stale flag must not stall this read behind a full-tree rescan.
      // A bounded scanner page (#505) already is this window. It is read with
      // the streamer's own injected-context check, so it counts in the served
      // space; the scanner's DEFAULT check would not drop the argv prompt, and
      // that is how mobile's ?msg_limit=80 once lost real user turns.
      // Otherwise prefer the offset-index window when warm (Claude), then slice
      // the in-memory `filtered` list.
      const page = indexWindow;
      if (indexWindow) indexTotal = indexWindow.total;
      const start = page?.fromIndex ?? windowStart;
      slice = page?.messages ?? boundedPage?.messages ?? filtered.slice(start, beforeIndex);
      fromIdx = start;
      const effectiveTotal = page?.total ?? total;
      messagePagination = {
        total: effectiveTotal,
        before_index: beforeIndex,
        from_index: start,
        has_more_older: start > 0,
        next_before_index: start > 0 ? start : null,
      };
      if (anchorIndex != null) messagePagination.anchor_index = anchorIndex;
      if (newerPaging) {
        messagePagination.has_more_newer = beforeIndex < effectiveTotal;
        messagePagination.next_after_index = beforeIndex < effectiveTotal ? beforeIndex : null;
      }
      // Delta-validity token: an after_index delta carries the conversation's
      // current etag so a client can detect that its stored cursor is stale
      // (etag mismatch → discard the cursor, refetch the tail). Only on the
      // forward-delta path (before_index takes precedence, so gate on the flag
      // not merely hasAfter); additive, so old clients ignore it.
      if (usedAfterIndex) {
        messagePagination.etag = etag;
      }
    }

    const messagesPayload = slice.map((m: any, localIdx: number) => {
      const clientMessageId = this.deps.clientMessageIds?.forUuid(m.uuid);
      const content: unknown[] = [];
      if (m.isThinking) {
        content.push({
          type: "thinking",
          thinking: m.thinkingContent ?? "",
          signature: m.thinkingSignature,
        });
      }
      for (const b of m.metadata?.toolUseBlocks ?? []) {
        content.push({ type: "tool_use", id: b.id, name: b.name, input: b.input });
      }
      for (const r of m.metadata?.toolResults ?? []) {
        content.push({
          type: "tool_result",
          tool_use_id: r.toolUseId,
          content: toolResultText(r.content),
          is_error: r.isError ?? false,
        });
      }
      return {
        uuid: m.uuid ?? null,
        message_index: fromIdx + localIdx,
        role: m.role,
        timestamp: m.timestamp,
        text: m.text,
        tool_calls: m.metadata?.toolUses ?? [],
        has_images: m.hasImages ?? false,
        parent_uuid: m.parentUuid ?? null,
        permission_mode: m.permissionMode ?? null,
        is_sidechain: m.isSidechain ?? false,
        is_tool_result: m.isToolResult ?? false,
        attachment: m.attachment ?? null,
        content,
        // Only on a prompt sent with a clientMessageId, so other rows are unchanged.
        ...(clientMessageId ? { client_message_id: clientMessageId } : {}),
        // Only on a compaction summary row, so every other message's payload
        // is byte-identical to what it was before these fields existed.
        ...(m.isCompactSummary
          ? {
              is_compact_summary: true,
              compaction: m.compaction
                ? {
                    trigger: m.compaction.trigger ?? null,
                    pre_tokens: m.compaction.preTokens ?? null,
                    post_tokens: m.compaction.postTokens ?? null,
                  }
                : null,
            }
          : {}),
        // Only on a multi-agent turn that ended in terminal_failure.
        ...(m.failed ? { failed: true } : {}),
      };
    });

    // Byte budget. A page is bounded by `msg_limit` (capped at 500), but a
    // count says nothing about what actually lands in a phone's heap: locally
    // measured conversations run p50 315 KB and max 22.8 MB, so the same 500
    // messages can be two orders of magnitude apart in size. `max_bytes` drops
    // the OLDEST messages of the page until the rest fit, keeping the newest —
    // the client wants the tail, and it pages backward from there.
    //
    // No `truncated` flag: a trimmed page is exactly a page with older messages
    // behind it, which `has_more_older`/`next_before_index` already say. The
    // only genuinely new fact is what the budget spent, so that is all that is
    // added.
    const requestedMaxBytes = intParam(url, "max_bytes", 0);
    if (requestedMaxBytes > 0 && messagesPayload.length > 0) {
      const budget = Math.min(requestedMaxBytes, MAX_BYTES_CEILING);
      let used = 0;
      let firstKept = messagesPayload.length - 1;
      for (let i = messagesPayload.length - 1; i >= 0; i--) {
        // Bytes, not string length: a Hebrew or emoji-heavy conversation is up
        // to 4x its UTF-16 length on the wire, and undercounting is how a
        // budget silently stops binding for exactly the users it matters to.
        const size = Buffer.byteLength(JSON.stringify(messagesPayload[i]));
        // The newest message is served whatever its size — a blank screen is
        // worse than an over-budget one, and there is no smaller page to fall
        // back to.
        if (i < messagesPayload.length - 1 && used + size > budget) break;
        used += size;
        firstKept = i;
      }
      if (firstKept > 0) {
        messagesPayload.splice(0, firstKept);
        // message_index is absolute (fromIdx + localIdx at map time), so the
        // remaining entries keep their correct indices; only the page's own
        // start moves, and with it the cursor a client pages older from.
        if (messagePagination) {
          const newFrom = fromIdx + firstKept;
          messagePagination.from_index = newFrom;
          messagePagination.has_more_older = newFrom > 0;
          messagePagination.next_before_index = newFrom > 0 ? newFrom : null;
        }
      }
      if (messagePagination) messagePagination.served_bytes = used;
    }

    const conv = conversation as any;
    // `id` may be a live session's PTY placeholder; the cache row is keyed by the
    // bound transcript id, and a miss here would default the label to claude-code.
    const cachedConvMeta =
      this.cache?.getMetaById(this.deps.resolveConversationLookupId(id)) ??
      this.cache?.getMetaById(id);
    const convProvider = coerceProviderForRunner(
      this.sessionStore.getManaged(id)?.provider ?? conv.provider ?? cachedConvMeta?.provider,
    );
    const availability = classifyResumability(conv.projectPath);
    // When the offset index served a fresher view than the scanner snapshot,
    // the meta (message_count / last_updated_at) must reflect what was actually
    // served — otherwise meta disagrees with the messages array. Prefer the
    // index total and the newest served message's timestamp.
    //
    // The base is `total` (= `filtered.length`): the inherited prefix plus this
    // file's own turns, each through `servableFilter`, so the whole number sits in
    // the one space this response serves in. Taking it whole is also what counts
    // the prefix, so a fork's meta does not say "0 messages" while its body
    // carries 21 and the hub row disagrees with the open conversation.
    //
    // It replaces `conv.messageCount + inheritedFiltered.length`, which added a
    // POST-filter prefix length to the scanner's RAW count — for Codex that
    // count still holds the AGENTS.md / permissions lines `servableFilter` drops —
    // producing a number in neither space: a fork carrying one injected line in
    // its own file reported 7 against a body of 6.
    //
    // Freshness is then carried across as a DELTA rather than by swapping the
    // raw `indexTotal` in for the own half, because only the delta is known to
    // be filter-free. Both `indexTotal` and `total` now count in the served
    // space for either provider — the index writer applies the same
    // leading-injected-context rule this handler does — so the delta is exactly
    // the messages the index has read past the scanner's snapshot, and adding it
    // cannot reintroduce a preamble line the body does not carry.
    //
    // Equivalent to `indexFresh ? indexTotal : total` on every input reachable
    // today: every Conversation the meta block can see is built with
    // `messageCount: messages.length` (the scanner's parseConversation /
    // parseCodexConversation / assemble, and `shellConversationForInherited`).
    // The delta is preferred because it localizes the "no messages were
    // filtered here" assumption to the newly-appended region instead of
    // asserting it over the whole conversation.
    const indexFreshDelta =
      indexTotal != null && indexTotal > conv.messageCount ? indexTotal - conv.messageCount : 0;
    const metaMessageCount = total + indexFreshDelta;
    const metaLastUpdatedAt =
      indexTotal != null && indexTotal > conv.messageCount
        ? (slice.at(-1)?.timestamp ?? conv.timestamp)
        : conv.timestamp;
    const flow = this.deps.latestFlow?.(id) ?? null;
    const body: Record<string, unknown> = {
      meta: withCamelMetaAliases({
        id,
        ...this.liveTag(external, id),
        isSubagent: this.cache?.getMetaById(id)?.isSubagent,
        parentConversationId: this.cache?.getMetaById(id)?.parentConversationId,
        profile_id: conv.account,
        project_name: conv.projectName,
        session_name: conv.sessionName || undefined,
        project_path: conv.projectPath,
        file_path: conv.filePath,
        last_updated_at: metaLastUpdatedAt,
        message_count: metaMessageCount,
        last_prompt: conv.lastPrompt ?? undefined,
        provider: convProvider,
        resumable: isProviderResumable(convProvider, availability.resumable),
        ...(availability.unavailable_reason && {
          unavailable_reason: availability.unavailable_reason,
        }),
        // Additive: an older client ignores it and simply sees a longer
        // conversation, which is still the fix. A newer one draws the seam.
        ...(flow && { flow }),
        ...(inherited && {
          inherited_history: {
            source_id: inherited.sourceId,
            source_provider: CODEX_CLI_PROVIDER,
            through_message_index: inheritedFiltered.length,
            forked_at: inherited.forkedAt,
            unavailable_reason: inherited.unavailableReason,
          },
        }),
      }),
      messages: messagesPayload,
    };
    if (messagePagination) body.message_pagination = messagePagination;
    // Claude only; a failed read drops the field rather than the conversation.
    if (wantsBackgroundAgents && convProvider === CLAUDE_CODE_PROVIDER && conv.filePath) {
      try {
        body.backgroundAgents = await readClaudeBackgroundAgents(conv.filePath);
      } catch (err) {
        this.log.warn("conversation.background_agents_failed", {
          event: "conversation.background_agents_failed",
          conversationId: id,
          err,
        });
      }
    }
    if (conv.turnDurations?.length) {
      body.turn_durations = conv.turnDurations.map((d: any) => ({
        duration_ms: d.durationMs,
        message_count: d.messageCount,
        uuid: d.uuid,
      }));
    }
    // Always send the ETag on the 200 so the client can store it and send it
    // back as If-None-Match next time. Old clients ignore the header. As on the
    // 304 above, exposing it to browsers is `corsMiddleware`'s job.
    res.writeHead(200, {
      "Content-Type": "application/json",
      ETag: etag,
    });
    res.end(JSON.stringify(body));
  }

  // Resolves an active search query to the message a client should anchor to
  // inside one conversation. Matching is body-only (text first, then
  // thinking/tool payloads) — a metadata-only search hit (project path, title)
  // has no scroll target and returns 404 search_target_not_found.
  //
  // Implements HTTP QUERY (RFC 10008): the search query travels in a JSON
  // request body instead of a URL query param — QUERY is safe + idempotent +
  // cacheable like GET, but (like POST) can carry a body, which fits this
  // endpoint's single-string input exactly. `Accept-Query` advertises the
  // supported request media type per the spec.
  async handleSearchTarget(id: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const contentType = (own(req.headers, "content-type") ?? "").split(";")[0].trim();
    if (contentType && contentType !== "application/json") {
      res.setHeader("Accept-Query", "application/json");
      json(res, 415, {
        error: "Unsupported Content-Type; expected application/json",
        code: "unsupported_media_type",
      });
      return;
    }

    let body: unknown;
    try {
      body = await readBody(req);
    } catch (err) {
      if (err instanceof BodyTooLargeError) throw err;
      res.setHeader("Accept-Query", "application/json");
      json(res, 422, { error: "Malformed JSON body", code: "invalid_query" });
      return;
    }

    const q =
      typeof (body as { q?: unknown })?.q === "string" ? (body as { q: string }).q.trim() : "";
    if (!q) {
      res.setHeader("Accept-Query", "application/json");
      json(res, 422, { error: "Missing or empty query field: q", code: "invalid_query" });
      return;
    }
    if (q.length > 256) {
      res.setHeader("Accept-Query", "application/json");
      json(res, 422, { error: "Query too long (max 256 characters)", code: "invalid_query" });
      return;
    }

    const conversation = await this.findConversationByUuid(id);
    if (!conversation) {
      json(res, 404, { error: "Conversation not found", code: "not_found" });
      return;
    }

    const target = findSearchTarget(conversation.messages as unknown as SearchableMessage[], q);
    if (!target) {
      json(res, 404, { error: "No message body matches query", code: "search_target_not_found" });
      return;
    }

    res.setHeader("Accept-Query", "application/json");
    json(res, 200, {
      query: q,
      message_index: target.messageIndex,
      uuid: target.uuid,
      snippet: target.snippet,
      match_indexes: target.matchIndexes,
      total_matches: target.totalMatches,
    });
  }

  // QUERY (RFC 10008) twin of GET /api/search: `q` and `limit` arrive in a JSON
  // body, validated with the same 415/422 shape as handleSearchTarget, then
  // handed to handleSearch so both methods return identical results.
  async handleSearchQuery(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const reject = (status: number, error: string, code: string) => {
      res.setHeader("Accept-Query", "application/json");
      json(res, status, { error, code });
    };
    const contentType = (req.headers["content-type"] ?? "").split(";")[0].trim();
    if (contentType && contentType !== "application/json") {
      reject(415, "Unsupported Content-Type; expected application/json", "unsupported_media_type");
      return;
    }

    let body: { q?: unknown; limit?: unknown } | null;
    try {
      body = await readBody(req);
    } catch {
      reject(422, "Malformed JSON body", "invalid_query");
      return;
    }

    const q = typeof body?.q === "string" ? body.q.trim() : "";
    if (!q) {
      reject(422, "Missing or empty query field: q", "invalid_query");
      return;
    }
    if (q.length > MAX_QUERY_LENGTH) {
      reject(422, `Query too long (max ${MAX_QUERY_LENGTH} characters)`, "invalid_query");
      return;
    }
    if (body?.limit !== undefined && !Number.isInteger(body.limit)) {
      reject(422, "Invalid field: limit must be an integer", "invalid_query");
      return;
    }

    const url = new URL("http://localhost/api/search");
    url.searchParams.set("q", q);
    if (body?.limit !== undefined) url.searchParams.set("limit", String(body.limit));
    res.setHeader("Accept-Query", "application/json");
    await this.handleSearch(url, res);
  }

  async handleSearch(url: URL, res: ServerResponse): Promise<void> {
    let parsed: ParsedSearchQuery;
    try {
      parsed = parseSearchQuery(url.searchParams);
    } catch (err) {
      if (err instanceof SearchQueryError) {
        json(res, 400, { error: err.message, code: err.code });
        return;
      }
      throw err;
    }
    const { q, limit, offset, filters } = parsed;
    const startedAt = Date.now();

    const engine = this.deps.searchEngine?.() ?? "auto";
    if (engine !== "memory") {
      let reason = "index_not_ready";
      try {
        await this.scannerManager.refreshForSearch();
        const answer = this.cache?.searchIndex.query({
          query: q,
          limit,
          offset,
          ...filters,
        });
        if (answer) {
          const items = answer.hits.map((hit) => this.adaptSearchResult(this.ftsResult(hit, q)));
          this.deps.log().info("search", { event: "search.engine", engine: "fts" });
          await this.sendSearch(res, startedAt, items, {
            total: answer.total,
            offset,
            hasMore: offset + items.length < answer.total,
          });
          return;
        }
      } catch (err) {
        reason = "query_failed";
        this.deps.log().warn("search", {
          event: "search.fts_failed",
          error: err instanceof Error ? err.message : String(err),
        });
      }
      if (engine === "fts") {
        json(res, 503, {
          error: "The search index is not available",
          code: "SEARCH_INDEX_UNAVAILABLE",
        });
        return;
      }
      this.deps.log().info("search", { event: "search.engine", engine: "memory", reason });
    } else {
      this.deps
        .log()
        .info("search", { event: "search.engine", engine: "memory", reason: "setting" });
    }

    const scanner = await this.scannerManager.get();
    const results = await search(
      q,
      {
        // Fetch beyond the requested page: filters below are applied AFTER the
        // scanner returns, so slicing at `limit` here would drop results that a
        // later page should contain. Bounded so a broad query cannot pull an
        // unbounded set into memory.
        limit: Math.min(offset + limit * SEARCH_OVERFETCH, SEARCH_MAX_SCAN),
        include: "conversations",
        ...(this.scanProfiles ? { profiles: this.scanProfiles } : {}),
        ...this.scannerManager.codexScanOpts(),
      },
      scanner,
    );
    this.cache?.upsertFromScannerMeta(results.map((r: any) => r.meta));
    const publicResults = results.flatMap((r) => {
      const meta = this.publicScannerMeta(r.meta);
      return meta ? [{ ...r, meta }] : [];
    });
    const adapted = publicResults.map((r: any) => this.adaptSearchResult(r));

    const visible = adapted.filter((r) => this.cache?.isVisible(r.id) ?? true);
    const page = paginate(applyFilters(visible, filters), offset, limit);
    await this.sendSearch(res, startedAt, page.items, page);
  }

  /** One search result in the response shape, from either engine's `{ meta, score, matches }`. */
  private adaptSearchResult(r: { meta: ConversationMeta; score: number; matches?: SearchMatch[] }) {
    return {
      // Use sessionId so the id matches /api/conversations and resolves via
      // findConversationByUuid — a client can round-trip a search result into
      // GET /api/conversations/:id or the search-target QUERY. The old
      // filename-stem derivation produced an id no other endpoint recognized.
      id: this.cache?.getIdByFilePath(r.meta.filePath) ?? r.meta.sessionId ?? r.meta.id,
      title: r.meta.projectName,
      sessionName: r.meta.sessionName || undefined,
      filePath: r.meta.filePath,
      projectPath: r.meta.projectPath,
      branch: r.meta.gitBranch ?? undefined,
      account: r.meta.account,
      preview: r.meta.preview || undefined,
      messageCount: r.meta.messageCount,
      lastActivity: r.meta.timestamp,
      firstMessage: r.meta.firstMessage ?? undefined,
      lastMessage: r.meta.lastMessage ?? undefined,
      provider: r.meta.provider ?? CLAUDE_CODE_PROVIDER,
      // The scanner already computes relevance and match snippets; the previous
      // adapter discarded both, so results arrived in an unexplained order with
      // no indication of WHY anything matched.
      score: r.score,
      matches: Array.isArray(r.matches)
        ? r.matches.map((m: SearchMatch) => ({
            field: m.field,
            snippet: m.snippet,
            // Offsets into `snippet` for the matched tokens. Absent on metadata
            // hits, and on scanners older than the one that added them.
            highlights: m.highlights,
          }))
        : [],
    };
  }

  /**
   * An index hit as the scanner would have returned it: the first body column
   * with a hit becomes the `content` match, then the metadata matches. A hit
   * only in a metadata column has no snippet, so `matches` falls back to the
   * metadata matches, and `generateMatches` ends on the preview: never empty.
   */
  private ftsResult(hit: SearchHit, q: string) {
    const { meta } = hit;
    const raw = [hit.snippets.text, hit.snippets.thinking, hit.snippets.tools].find((snippet) =>
      snippet.includes("\u0002"),
    );
    const metadata = generateMatches(meta, q);
    const matches: SearchMatch[] = raw
      ? [
          { field: "content", ...parseFtsSnippet(raw) },
          ...metadata.filter((m) => m.field !== "preview"),
        ]
      : metadata;
    return { meta, score: hit.score, matches };
  }

  private async sendSearch(
    res: ServerResponse,
    startedAt: number,
    items: Array<{ id: string }>,
    page: { total: number; offset: number; hasMore: boolean },
  ): Promise<void> {
    // Same non-blocking read as the single view: a cold process scan must not
    // hold a search response, and an untagged row is the safe fallback.
    const external = await this.externalConversationIds(false);
    json(res, 200, {
      conversations: items.map((r) => ({ ...r, ...this.liveTag(external, r.id) })),
      hasMore: page.hasMore,
      offset: page.offset,
      total: page.total,
      // Query timing, so a slow search is diagnosable rather than merely felt.
      tookMs: Date.now() - startedAt,
    });
  }
}
