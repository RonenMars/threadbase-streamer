import { createProgressDedupeLRU } from "./agent/dedupe";
import { CLAUDE_CODE_PROVIDER, CODEX_CLI_PROVIDER } from "./providers";
import type {
  DiscoveredProcess,
  ExternalTurn,
  ManagedSession,
  SessionCursor,
  SessionListPage,
  SessionListQuery,
  SessionResponse,
  SessionSortKey,
  SortOrder,
} from "./types";
import { confidenceForSource } from "./types";

/** The peer protocol version whose messaging Claude Code 2.1.330 was checked against. */
const CHECKED_PEER_PROTOCOL = 1;

/**
 * The token Claude Code's @ picker inserts for a peer (2.1.330): bare for a word,
 * quoted otherwise. A name with a quote or a control character cannot be carried.
 */
export function peerMentionFor(name: string): string | undefined {
  if (!name || [...name].some((c) => c === '"' || c < " ")) return undefined;
  return /^[\w-]+$/.test(name) ? `@${name}` : `@"${name}"`;
}

/** The CLI's `uds:` address: characters outside its safe set are percent-encoded. */
export function peerAddressFor(socketPath: string): string {
  // ponytail: assumes the CLI's encoder is encodeURIComponent; only !'()*~ could differ.
  return `uds:${socketPath.replace(/[^A-Za-z0-9:_/.\\-]/g, (c) => encodeURIComponent(c))}`;
}

export class SessionStore {
  constructor(
    private readonly visibility: (id: string, session?: ManagedSession) => boolean = () => true,
    private readonly hasOpenPrompt: (id: string) => boolean = () => false,
    // Last transcript write for a conversation, from the cache. Discovery only
    // knows the process start time, which is not when the session was active.
    private readonly lastActivityFor: (id: string) => Date | undefined = () => undefined,
    // The resolved session name for a conversation, from the cache. Discovery
    // sees a process, not its transcript, so a rename or title is invisible to it.
    private readonly nameFor: (id: string) => string | undefined = () => undefined,
    // The project row for a folder, for a managed session nothing has linked
    // yet (no prompt, adopt, an unbound rollout, a restart). A lookup only: a
    // read never creates a project, since sessions are not project discovery.
    private readonly projectIdFor: (projectPath: string) => string | undefined = () => undefined,
    // Claude Code's peer name for a conversation, last seen by discovery.
    private readonly peerNameFor: (
      conversationId: string,
    ) => { name: string; source: string | null } | undefined = () => undefined,
    private readonly peerMessaging = false,
  ) {}

  // Conversation id → the peer inbox discovery saw this sweep, our own PTY
  // children included (recorded before the owned-pid filter).
  private livePeers = new Map<string, { socketPath: string; protocol?: number; name?: string }>();

  recordPeers(processes: DiscoveredProcess[]): void {
    if (!this.peerMessaging) return;
    this.livePeers.clear();
    for (const p of processes) {
      if (p.conversationId && p.peerMessaging) {
        this.livePeers.set(p.conversationId, { ...p.peerMessaging, name: p.peerName?.name });
      }
    }
  }

  private withPeerName(r: SessionResponse, conversationId: string): SessionResponse {
    const peer = this.peerNameFor(conversationId);
    const named = peer
      ? { ...r, peerName: peer.name, ...(peer.source && { peerNameSource: peer.source }) }
      : r;
    if (!this.peerMessaging || (r.provider ?? CLAUDE_CODE_PROVIDER) !== CLAUDE_CODE_PROVIDER)
      return named;
    const live = this.livePeers.get(conversationId);
    if (!live || live.protocol !== CHECKED_PEER_PROTOCOL) return { ...named, canMessage: false };
    const mention = peerMentionFor(live.name ?? peer?.name ?? "");
    return {
      ...named,
      canMessage: true,
      ...(mention && { peerMention: mention }),
      peerAddress: peerAddressFor(live.socketPath),
    };
  }
  private managed = new Map<string, ManagedSession>();
  private discovered = new Map<number, DiscoveredProcess>();

  addManaged(session: ManagedSession): void {
    this.managed.set(session.id, session);
  }

  /**
   * Multi-agent mode only. Attach a dedupe LRU to a session record. Idempotent —
   * calling twice keeps the existing LRU (and its contents).
   */
  initAgentSession(sessionId: string, dedupeCapacity: number): void {
    const session = this.managed.get(sessionId);
    if (!session) return;
    if (session.progressDedupeIds) return;
    session.progressDedupeIds = createProgressDedupeLRU(dedupeCapacity);
  }

  updateManaged(sessionId: string, updates: Partial<ManagedSession>): ManagedSession | null {
    const session = this.managed.get(sessionId);
    if (!session) return null;
    Object.assign(session, updates);
    // A phase only exists *within* a running turn, so leaving `running` clears
    // it. Enforced here rather than at each transition because only markReady
    // (running -> waiting_input) clears it in the runners: every other exit —
    // handleExit, putOnHold, failStartup, in both runners — would otherwise
    // leave a dead session reporting `{status:"idle", subStatus:"working"}`
    // forever, and a merging client cannot express a removed key. Keyed off
    // `updates.status` rather than the merged status so a phase write (which
    // carries no status) can never be dropped by a store copy that has not yet
    // seen the running transition.
    if (updates.status != null && updates.status !== "running") session.subStatus = null;
    // Likewise a suggestion exists only while the composer is waiting on input.
    if (updates.status != null && updates.status !== "waiting_input") {
      session.promptSuggestion = null;
    }
    // A turn started (or new input went in), so the prompt is no longer stuck.
    if (updates.status === "running") session.inputNotSubmitted = null;
    return session;
  }

  removeManaged(sessionId: string): boolean {
    return this.managed.delete(sessionId);
  }

  /**
   * The **live** stored record — mutating it mutates the store. Paired with
   * `get()`, which hands back a throwaway response copy. Prefer
   * `updateManaged()` for writes; this is for readers that need the internal
   * shape (Date fields, `rehydrated`, …) rather than the wire shape.
   */
  getManaged(sessionId: string): ManagedSession | null {
    return this.managed.get(sessionId) ?? null;
  }

  setDiscovered(processes: DiscoveredProcess[]): void {
    this.discovered.clear();
    for (const proc of processes) {
      this.discovered.set(proc.pid, proc);
    }
  }

  /** Discovered processes no managed session owns: agents running outside the streamer. */
  externalProcesses(): DiscoveredProcess[] {
    return [...this.discovered.values()].filter(
      (d) => d.conversationId == null || !this.ownsConversation(d.conversationId),
    );
  }

  /** Each external conversation's turn, from the process its session row is built from. */
  externalTurns(): Map<string, ExternalTurn | null> {
    const turns = new Map<string, ExternalTurn | null>();
    for (const d of this.externalProcesses()) {
      if (d.conversationId && !turns.has(d.conversationId)) {
        turns.set(d.conversationId, toExternalTurn(d));
      }
    }
    return turns;
  }

  /**
   * The status of the managed session working on this conversation, only while
   * it is running or waiting on the user. A stub with no process behind it
   * reports nothing, as in `ownsConversation`.
   */
  liveManagedStatus(conversationId: string): "running" | "waiting_input" | undefined {
    for (const s of this.managed.values()) {
      if (isProcessless(s)) continue;
      if (s.status !== "running" && s.status !== "waiting_input") continue;
      if (s.id === conversationId || s.boundConversationId === conversationId) return s.status;
    }
    return undefined;
  }

  /** The outside process running this conversation, or null. */
  externalFor(conversationId: string): DiscoveredProcess | null {
    return this.externalProcesses().find((d) => d.conversationId === conversationId) ?? null;
  }

  private hasDiscovered(conversationId: string): boolean {
    for (const d of this.discovered.values()) if (d.conversationId === conversationId) return true;
    return false;
  }

  /** Forget one discovered process, e.g. after the streamer terminated it. */
  dropDiscovered(pid: number): void {
    this.discovered.delete(pid);
  }

  /**
   * Whether a managed (streamer-spawned) session owns this conversation, under
   * any of the ids it is known by. Discovery enumerates every agent process on
   * the machine, the streamer's own PTY children included, and a Codex session
   * is keyed by a placeholder id while its process holds the real rollout — so
   * matching on `id` alone would report our own child as an external session,
   * one that terminate or adopt would then kill.
   */
  ownsConversation(conversationId: string): boolean {
    for (const s of this.managed.values()) {
      // A stub has no process behind it, so it cannot own one; letting it would
      // hide an outside process resumed after the PTY died.
      if (isProcessless(s)) continue;
      if (
        s.id === conversationId ||
        s.boundConversationId === conversationId ||
        s.resumedFromConversationId === conversationId
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * The **live** stored records — mutating an element mutates the store. Paired
   * with `list()`, which hands back throwaway response copies.
   */
  listManaged(): ManagedSession[] {
    return Array.from(this.managed.values());
  }

  // Build the session list: live PTY sessions (managed) merged with externally
  // discovered Claude processes. Managed sessions keyed by JSONL UUID take
  // priority — discovered processes with the same UUID are skipped.
  //
  // Returns freshly constructed response objects, NOT references into the
  // store — hence `Readonly`: writing to one changes nothing, so the compiler
  // refuses it. Persist state with `updateManaged()`; to decorate a response,
  // build a new object (`{ ...s, … }`) as `withReconciledLifecycle` does.
  list(ptyAttachedIds: Set<string>): readonly Readonly<SessionResponse>[] {
    const results: SessionResponse[] = [];
    const seenIds = new Set<string>();

    for (const s of this.managed.values()) {
      if (!this.visibility(s.boundConversationId ?? s.id, s)) continue;
      // The outside process replaces the stub's historical row.
      if (isProcessless(s) && this.hasDiscovered(s.boundConversationId ?? s.id)) continue;
      results.push(
        this.withPeerName(
          managedToResponse(
            s,
            ptyAttachedIds.has(s.id),
            this.hasOpenPrompt(s.id),
            this.projectIdFor,
          ),
          s.boundConversationId ?? s.id,
        ),
      );
      seenIds.add(s.id);
    }

    for (const d of this.discovered.values()) {
      if (!d.conversationId) continue;
      if (!this.visibility(d.conversationId)) continue;
      if (seenIds.has(d.conversationId) || this.ownsConversation(d.conversationId)) continue;
      results.push(
        this.withPeerName(
          discoveredToResponse(
            d,
            d.conversationId,
            this.lastActivityFor(d.conversationId),
            this.nameFor(d.conversationId),
            this.projectIdFor,
          ),
          d.conversationId,
        ),
      );
      seenIds.add(d.conversationId);
    }

    return results;
  }

  // A freshly constructed response object, NOT a reference into the store —
  // hence `Readonly`, for the same reason as `list()` above. Use `getManaged()`
  // when you want the live record.
  get(sessionId: string, ptyAttachedIds: Set<string>): Readonly<SessionResponse> | null {
    const managed = this.managed.get(sessionId);
    if (managed && !(isProcessless(managed) && this.hasDiscovered(sessionId))) {
      return this.withPeerName(
        managedToResponse(
          managed,
          ptyAttachedIds.has(sessionId),
          this.hasOpenPrompt(sessionId),
          this.projectIdFor,
        ),
        managed.boundConversationId ?? sessionId,
      );
    }

    if (this.ownsConversation(sessionId)) return null;
    for (const d of this.discovered.values()) {
      if (d.conversationId === sessionId) {
        return this.withPeerName(
          discoveredToResponse(
            d,
            sessionId,
            this.lastActivityFor(sessionId),
            this.nameFor(sessionId),
            this.projectIdFor,
          ),
          sessionId,
        );
      }
    }

    return null;
  }

  // Paginated, sorted, filtered view over the same merged data list() exposes.
  // The discovery cache can mutate the underlying set between requests, so the
  // cursor encodes both the chosen sort key value and the session id as a
  // tiebreaker. New sessions appearing mid-scan are picked up on the next
  // refetch — see plan for caveats.
  paginate(ptyAttachedIds: Set<string>, query: SessionListQuery): SessionListPage {
    const all = this.list(ptyAttachedIds);

    const filtered = query.status?.length
      ? all.filter((s) => query.status?.includes(s.status))
      : all;

    const sorted = [...filtered].sort(makeComparator(query.sortBy, query.order));

    const total = sorted.length;

    const startIdx = query.cursor
      ? findCursorBoundary(sorted, decodeCursor(query.cursor), query.sortBy, query.order)
      : 0;
    const page = sorted.slice(startIdx, startIdx + query.limit);
    const last = page[page.length - 1];
    const nextCursor =
      last && startIdx + page.length < sorted.length
        ? encodeCursor({ k: getSortValue(last, query.sortBy) ?? "", id: last.id })
        : null;

    return { sessions: page, nextCursor, total };
  }
}

// Cursor encoding is opaque to clients: base64url(JSON({ k, id })).
export function encodeCursor(c: SessionCursor): string {
  return Buffer.from(JSON.stringify(c), "utf8").toString("base64url");
}

export function decodeCursor(s: string): SessionCursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(s, "base64url").toString("utf8"));
  } catch {
    throw new Error("INVALID_CURSOR");
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    typeof (parsed as SessionCursor).id !== "string" ||
    !["string", "number"].includes(typeof (parsed as SessionCursor).k)
  ) {
    throw new Error("INVALID_CURSOR");
  }
  return parsed as SessionCursor;
}

function getSortValue(s: SessionResponse, key: SessionSortKey): string | number | undefined {
  switch (key) {
    case "startedAt":
      return s.startedAt;
    case "lastActivityAt":
      return s.lastActivityAt ?? s.startedAt;
    case "projectName":
      return s.projectName;
    case "status":
      return statusSortValue(s);
  }
}

// `sortBy=status` sorts by an explicit rank, not by the status string: the two
// live statuses (`running`, `waiting_input`) rank ahead of `idle` as one bucket,
// and inside a bucket the most recently active session comes first — the order a
// client renders anyway. A lexicographic sort put `idle` first on `asc`.
//
// Both halves are folded into ONE ascending string rather than a rank plus a
// secondary comparator key, because `findCursorBoundary` resumes a page from
// `{k, id}` alone: a secondary key it cannot see would put the boundary scan and
// the sort in disagreement. (Pagination over `status` is still racy by nature —
// the key mutates and the list is re-derived per request — that is unchanged and
// out of scope here.)
//
// `order=desc` therefore reverses the whole thing: `idle` first, oldest first.
function statusSortValue(s: SessionResponse): string {
  const rank = s.status === "idle" ? 1 : 0;
  const activeAt = Date.parse(s.lastActivityAt ?? s.startedAt);
  // Complement so newest sorts first under an ascending compare. Fixed width so
  // the comparison stays lexicographic-safe.
  const recency = String(1e15 - (Number.isNaN(activeAt) ? 0 : activeAt)).padStart(16, "0");
  return `${rank}:${recency}`;
}

function compareValues(a: string | number | undefined, b: string | number | undefined): number {
  // Undefined sorts last regardless of order; callers normalise via getSortValue
  // so this branch only fires for genuinely missing values.
  if (a === undefined && b === undefined) return 0;
  if (a === undefined) return 1;
  if (b === undefined) return -1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a).localeCompare(String(b));
}

function makeComparator(key: SessionSortKey, order: SortOrder) {
  const dir = order === "asc" ? 1 : -1;
  return (a: SessionResponse, b: SessionResponse): number => {
    const cmp = compareValues(getSortValue(a, key), getSortValue(b, key)) * dir;
    if (cmp !== 0) return cmp;
    // Tiebreaker on id is always ascending so the total order is stable
    // regardless of `order`.
    return a.id.localeCompare(b.id);
  };
}

// Returns the index of the first element strictly *after* the cursor under the
// chosen ordering. Linear scan is fine: total session counts are in the
// hundreds, not millions.
function findCursorBoundary(
  sorted: SessionResponse[],
  cursor: SessionCursor,
  key: SessionSortKey,
  order: SortOrder,
): number {
  const dir = order === "asc" ? 1 : -1;
  for (let i = 0; i < sorted.length; i++) {
    const item = sorted[i];
    const cmp = compareValues(getSortValue(item, key), cursor.k) * dir;
    if (cmp > 0) return i;
    if (cmp === 0 && item.id.localeCompare(cursor.id) > 0) return i;
  }
  return sorted.length;
}

/** Multi-agent sessions set `currentTurnId` (possibly null); PTY sessions leave it undefined. */
function isLiveMultiAgent(s: ManagedSession): boolean {
  return s.currentTurnId !== undefined && (s.status === "running" || s.status === "waiting_input");
}

function managedToResponse(
  s: ManagedSession,
  ptyAttached: boolean,
  hasOpenPrompt: boolean,
  projectIdFor: (projectPath: string) => string | undefined,
): SessionResponse {
  const projectId = s.projectId ?? projectIdFor(s.projectPath);
  return {
    isSubagent: s.isSubagent ?? false,
    parentConversationId: s.parentConversationId ?? null,
    id: s.id,
    conversationId: s.id,
    provider: s.provider ?? CLAUDE_CODE_PROVIDER,
    status: s.status,
    // Lifecycle for a session this run knows about. `attached` while we hold
    // its PTY; once the PTY is gone the session is terminal from this run's
    // perspective — `failed` when it recorded a reason, else `completed`.
    // A `rehydrated` stub is the exception: the boot rehydrator seeded it from
    // the durable registry, so it is a previous run's session with no process
    // behind it — `resumable`, and `historical` rather than `managed`
    // (docs/plans/live-sessions-persistence-plan.md §4, Phase 1).
    // A session this run itself put on hold (grace timer, explicit hold_session,
    // idle reaper) is the other exception: the PTY is gone the same way an exit
    // leaves it gone, but the conversation is still resumable, not terminal —
    // `putOnHold` records that by leaving `statusSource: "shutdown"` (the only
    // place either runner sets it), so it is checked here alongside `rehydrated`.
    // Multi-agent sessions never have a PTY (`currentTurnId` is defined — null
    // while idle between turns — only on that path). While their status is
    // still live they are `attached`, not terminal (#438).
    // Otherwise, terminal requires evidence of termination — a recorded
    // `failureReason`, or the `completedAt` every exit path stamps. Without
    // either, no PTY here means the spawn has not landed, which is `starting`,
    // not `completed` (tb-mobile #508). Scoped to the PTY path only
    // (`currentTurnId === undefined`) — multi-agent never stamps `completedAt`
    // at all, so an idle multi-agent session (no pre-attach race to
    // disambiguate) stays `completed` regardless.
    lifecycle:
      ptyAttached || isLiveMultiAgent(s)
        ? "attached"
        : s.rehydrated || s.statusSource === "shutdown"
          ? "resumable"
          : s.failureReason != null
            ? "failed"
            : s.currentTurnId === undefined && s.completedAt == null
              ? "starting"
              : "completed",
    lifecycleSource:
      ptyAttached || isLiveMultiAgent(s)
        ? s.reconciled
          ? "reconcile"
          : "spawn"
        : s.rehydrated
          ? "reconcile"
          : s.currentTurnId === undefined && s.completedAt == null
            ? "spawn"
            : "exit",
    // We own its PTY, so `status` is the authoritative signal — no inferred
    // `activity` is attached for managed sessions.
    ownership: s.rehydrated ? "historical" : "managed",
    projectPath: s.projectPath,
    ...(s.additionalPaths?.length && { additionalPaths: s.additionalPaths }),
    projectName: s.projectName,
    branch: s.branch,
    lastOutput: s.lastOutput,
    // A rehydrated stub has no process behind it, so "now" is not when it was
    // last active. A hard kill (Task Scheduler, taskkill, a reboot) never runs
    // recordShutdownState and leaves completed_at null; counting to now made
    // clients read `startedAt + elapsedMs` as activity "now" on every fetch.
    elapsedMs:
      (s.completedAt ?? (s.rehydrated ? (s.lastActivityAt ?? s.startedAt) : new Date())).getTime() -
      s.startedAt.getTime(),
    promptCount: s.promptCount,
    startedAt: s.startedAt.toISOString(),
    completedAt: s.completedAt?.toISOString() ?? null,
    // Unconditional, like completedAt above — do NOT move this into the
    // `...(x != null && { x })` block below. That guard uses loose `!=`, which
    // catches null as well as undefined, and would turn an explicit "no phase"
    // back into an absent key. The client merges session frames, so an absent
    // key keeps the previous value and the indicator latches on a finished
    // turn — the tb-mobile PR #647 bug, arriving through the serialiser.
    subStatus: s.subStatus ?? null,
    // Unconditional for the same reason as subStatus: absence must never be a
    // third state on the wire.
    promptSuggestion: s.promptSuggestion ?? null,
    // We own this process; an external turn reported for the conversation
    // before the streamer took it over must not survive a merge.
    externalTurn: null,
    inputNotSubmitted: s.inputNotSubmitted ?? null,
    hasOpenPrompt,
    ptyAttached,
    ...(projectId != null && { projectId }),
    ...(s.sessionName != null && { sessionName: s.sessionName }),
    ...(s.model != null && { model: s.model }),
    ...(s.effort != null && { effort: s.effort }),
    ...(s.account != null && { account: s.account }),
    ...(s.messageCount != null && { messageCount: s.messageCount }),
    ...(s.preview != null && { preview: s.preview }),
    ...(s.firstMessageText != null && { firstMessageText: s.firstMessageText }),
    ...(s.firstMessageAt != null && { firstMessageAt: s.firstMessageAt.toISOString() }),
    ...(s.lastMessageText != null && { lastMessageText: s.lastMessageText }),
    ...(s.lastMessageAt != null && { lastMessageAt: s.lastMessageAt.toISOString() }),
    ...(s.lastMessageRole != null && { lastMessageRole: s.lastMessageRole }),
    ...(s.lastActivityAt != null && { lastActivityAt: s.lastActivityAt.toISOString() }),
    // C3: how the status was derived, and how far to trust it. Confidence is
    // derived from the source rather than stored, so the two cannot disagree.
    ...(s.statusSource != null && {
      statusSource: s.statusSource,
      statusConfidence: confidenceForSource(s.statusSource),
    }),
    ...(s.statusUpdatedAt != null && { statusUpdatedAt: s.statusUpdatedAt.toISOString() }),
    // Only a multi-agent session carries currentTurnId (null between turns).
    // It is the turn lock itself, so a client can tell a turn is in flight
    // even while a sign-off card holds the status at waiting_input.
    ...(s.currentTurnId !== undefined && { multiAgent: true, currentTurnId: s.currentTurnId }),
    ...(s.flow && { flow: s.flow }),
    ...(s.step && { step: s.step }),
    ...(s.ending && { ending: s.ending }),
    ...(s.filePath != null && { filePath: s.filePath }),
    ...(s.failureReason != null && { failureReason: s.failureReason }),
    ...(s.resumedFromConversationId != null && {
      resumedFromConversationId: s.resumedFromConversationId,
    }),
    ...(s.forkedFromConversationId != null && {
      forkedFromConversationId: s.forkedFromConversationId,
    }),
    ...(s.boundConversationId != null && { boundConversationId: s.boundConversationId }),
    ...(s.interruptedStatus != null && { interruptedStatus: s.interruptedStatus }),
  };
}

function discoveredToResponse(
  d: DiscoveredProcess,
  conversationId: string,
  lastActivityAt: Date | undefined,
  sessionName: string | undefined,
  projectIdFor: (projectPath: string) => string | undefined,
): SessionResponse {
  const projectId = projectIdFor(d.projectPath);
  return {
    id: conversationId,
    conversationId,
    provider: d.provider,
    // Stays "idle" deliberately: we cannot see this process's prompt state, and
    // reporting `running` would route mobile to the destructive Overtake screen.
    // Liveness travels in the additive fields below instead.
    status: "idle",
    ownership: "external",
    // Discovery just enumerated this PID, so it was alive moments ago. We never
    // report "gone" here — a vanished process simply stops being listed.
    processLiveness: "alive",
    // Alive, but spawned outside this streamer, so we hold no PTY for it. That
    // is precisely `detached` — and it is strictly more informative than the
    // `status: "idle"` above, which discovery is forced to report because it
    // cannot see the process's prompt state.
    lifecycle: "detached",
    lifecycleSource: "probe",
    // No PTY here, so nothing to scrape and no phase to report. Emitted
    // explicitly rather than omitted, for the same reason as in
    // managedToResponse: absence must never be a third state on the wire.
    subStatus: null,
    promptSuggestion: null,
    inputNotSubmitted: null,
    // Its prompts are on a screen we cannot see.
    hasOpenPrompt: false,
    projectPath: d.projectPath,
    projectName: d.projectName,
    branch: d.branch,
    lastOutput: "",
    // Not counted to now: clients read `startedAt + elapsedMs` as the last
    // activity, so a quiet external session would read as active "now".
    elapsedMs: (lastActivityAt ?? d.startedAt).getTime() - d.startedAt.getTime(),
    promptCount: 0,
    startedAt: d.startedAt.toISOString(),
    completedAt: null,
    ptyAttached: false,
    pid: d.pid,
    ...(lastActivityAt && { lastActivityAt: lastActivityAt.toISOString() }),
    ...(projectId != null && { projectId }),
    ...(sessionName && { sessionName }),
    externalTurn: toExternalTurn(d),
  };
}

function toExternalTurn(d: DiscoveredProcess): ExternalTurn | null {
  if (!d.turnState) return null;
  return {
    state: d.turnState.state,
    updatedAt: d.turnState.updatedAt.toISOString(),
    ...(d.turnState.observedAt && { observedAt: d.turnState.observedAt.toISOString() }),
    source:
      d.turnState.source ??
      (d.provider === CODEX_CLI_PROVIDER ? "codex-rollout" : "claude-registry"),
    confidence: "inferred",
  };
}

/** A managed record with no process behind it: seeded at boot, or put on hold. */
function isProcessless(s: ManagedSession): boolean {
  return s.rehydrated === true || s.statusSource === "shutdown";
}
