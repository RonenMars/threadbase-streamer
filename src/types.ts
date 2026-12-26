import type { FlowRef, RunEnding, Stage, StepRef } from "@threadbase-sh/agent-types";
import type { ProgressDedupeLRU } from "./agent/dedupe";
import type { ClaudeFlagValues, EffortLevel, PermissionMode } from "./claude-flags";
import type { FeatureFlagValues } from "./feature-flags";
import type { ProviderName } from "./providers";
import type { ReplayLines } from "./pty-shared";
import type { Prompt } from "./schemas/prompt.schema";
import type { PromptEvent, PromptSnapshot } from "./services/prompts/promptRegistry";

// ─── Session Lifecycle ─────────────────────────────────────────────

export type SessionStatus = "running" | "waiting_input" | "idle";

/**
 * Phase axis *inside* `status === "running"` — what the agent is doing during a
 * turn. Deliberately a separate field rather than new SessionStatus members:
 * VALID_STATUSES rejects unknown values and the store drops sessions outside
 * the requested set, so a new status string would make those sessions vanish
 * from already-shipped apps. Additive fields are safe; additive values in a
 * union a shipped client filters on are not.
 *
 * The full set is defined here even though Codex only ever emits `working`
 * (its status bar is binary — Ready/Working, and claiming otherwise would be
 * invention). Defining it up front keeps a two-valued provider from fixing the
 * field's shape before Claude's richer footer lands. Consumers must ignore an
 * unrecognised value rather than coerce it.
 *
 * This union lives in exactly one place. Two independently-maintained copies of
 * a TUI-derived grammar have already drifted once (tb-mobile PR #647).
 */
export type AgentPhase = "thinking" | "streaming" | "hooks" | "acting" | "working";

/**
 * Process-lifetime axis for a managed session (C1 durable session runtime).
 * Orthogonal to SessionStatus — see SessionResponse.lifecycle for why the two
 * are separate, and docs/architecture/2026-07-24-durable-session-runtime.md.
 */
export type SessionLifecycle =
  | "attached" // this streamer run owns the PTY and streams its bytes
  | "starting" // registered, spawn in flight; not attached here and no exit observed
  | "detached" // process alive, but this run does not own its fd
  | "orphaned" // something is alive at the recorded pid, identity unconfirmed
  | "resumable" // no live process; provider history supports resume
  | "completed" // terminal, ended cleanly
  | "failed"; // terminal, ended badly

/**
 * How a SessionStatus was derived (C3).
 * See docs/architecture/2026-07-24-session-state-confidence.md.
 *
 * The runners already compute this at every transition — it was written to a log
 * line and discarded, so a status reached by a timer expiring was indistinguishable
 * on the wire from one reached by observing a prompt marker.
 */
export type StatusSource =
  | "spawn" // initial state when the process started
  | "prompt-marker" // a provider prompt marker appeared in the stream
  | "screen-marker" // marker found by re-reading the rendered screen
  | "turn-signal" // the provider signalled its turn started late or ended (title spinner, OSC 9;4, Working line)
  | "thread-ready" // a structured-event provider confirmed its thread exists and is idle (no turn has ended)
  | "user-input" // we wrote input, so it is running by construction
  | "process-exit" // the process exited; status follows from that
  | "timeout-fallback" // NO marker appeared; a timer elapsed and we assumed
  | "quiet-fallback" // the PTY fell silent during boot; we assumed
  | "shutdown"; // the streamer terminated it

/**
 * How much to trust the status.
 *
 * `observed` — something in the stream or the process told us.
 * `inferred` — a timer expired and we picked the most likely state.
 *
 * Deliberately two buckets rather than a numeric score: a percentage would imply
 * a calibration we have no data to support. The point is that a guess must never
 * be presented as an observation.
 */
export type StatusConfidence = "observed" | "inferred";

/** Confidence implied by each source. Inference is exactly the timer-driven paths. */
export function confidenceForSource(source: StatusSource): StatusConfidence {
  return source === "timeout-fallback" || source === "quiet-fallback" ? "inferred" : "observed";
}

export interface ManagedSession {
  isSubagent?: boolean;
  parentConversationId?: string | null;
  id: string; // JSONL UUID — the .jsonl filename under ~/.claude/projects/
  provider?: ProviderName;
  projectId?: string; // Stable identity into the projects table (added during migration).
  projectPath: string;
  /**
   * Directories beyond `projectPath` the agent may work in, already resolved
   * under the browse root. Spawned as `--add-dir`. Absent or empty means none.
   */
  additionalPaths?: string[];
  projectName: string;
  branch: string;
  status: SessionStatus;
  startedAt: Date;
  completedAt: Date | null;
  promptCount: number;
  lastOutput: string;
  failureReason?: string;
  /**
   * Machine-readable companion to `failureReason`, set only when the runner
   * recognised the failure. Currently just `codex_active_writer` (Codex's
   * single-writer lock), which the resume path maps to a structured 409 rather
   * than reporting a spawn as successful. Absent for every other failure.
   */
  failureCode?: string;
  sessionName?: string;
  model?: string;
  /**
   * Reasoning-effort tier this session is running with.
   *
   * Seeded from the resolved spawn config rather than scraped, because
   * `session_update` is event-driven and has no screen to read. `GET
   * /api/sessions/:id` still prefers a live status-line scrape, which is
   * authoritative if the user changed it inside the terminal.
   */
  effort?: string;
  account?: string;
  messageCount?: number;
  preview?: string;
  firstMessageText?: string;
  firstMessageAt?: Date;
  lastMessageText?: string;
  lastMessageAt?: Date;
  /** Who wrote `lastMessageText`; set from the same transcript line. */
  lastMessageRole?: "user" | "assistant";
  lastActivityAt?: Date;
  /**
   * How `status` was derived, and when (C3). Confidence is derived from the
   * source via confidenceForSource — storing both would let them disagree.
   */
  statusSource?: StatusSource;
  statusUpdatedAt?: Date;
  /**
   * Agent phase within a running turn, scraped from the rendered screen.
   * Optional internally (every existing construction site predates it), but
   * managedToResponse emits it unconditionally as `?? null` — on the wire
   * absence must never be a third state, because the client merges session
   * frames and a merge cannot express a removed key.
   *
   * Cleared in markReady() for the running -> waiting_input turn end, which is
   * the only exit a runner observes on screen. Every other way out of `running`
   * — handleExit, putOnHold, failStartup — is enforced by SessionStore
   * .updateManaged() instead: a phase exists only while the status is
   * `running`, so leaving it clears the field.
   */
  subStatus?: AgentPhase | null;
  /**
   * Claude Code's dim "next prompt" suggestion from the composer row, scraped
   * from cell attributes (see detectPromptSuggestion). Exists only while the
   * status is `waiting_input`; SessionStore.updateManaged() clears it on any
   * other status. Emitted unconditionally as `?? null` for the same reason as
   * `subStatus`.
   */
  promptSuggestion?: string | null;
  /**
   * The last prompt stayed in the composer after the resent Enter (the
   * `input_not_submitted` session event), kept so a client that reloads or
   * reconnects still sees it. Cleared when the session next enters `running`.
   */
  inputNotSubmitted?: InputNotSubmitted | null;
  filePath?: string;
  resumedFromConversationId?: string;

  /**
   * This session was seeded from the durable registry at boot, not spawned by
   * this run — there is no PTY behind it and never was one in this process.
   *
   * INTERNAL. It never reaches the wire: `managedToResponse` translates it into
   * the already-defined `ownership: "historical"` + `lifecycle: "resumable"`
   * pair, so no client needs to learn a new field to render a recovered session.
   * Cleared implicitly when a resume overwrites the stub with a real session.
   */
  rehydrated?: boolean;

  /**
   * This live session was re-adopted from the pty-host during boot rather than
   * spawned by this streamer process. Internal lifecycle provenance only.
   */
  reconciled?: boolean;

  /**
   * What this session was doing when the streamer stopped it, for a stub whose
   * `status` had to flatten to `idle`. Only ever set from a registry row whose
   * `status_source` is `shutdown` — the one source that means "we ended this",
   * as opposed to the agent finishing or a crash freezing the row mid-turn.
   */
  interruptedStatus?: "running" | "waiting_input";

  /**
   * Set once a live session's underlying persisted conversation file is
   * discovered after the fact (currently: fresh Codex sessions, whose
   * rollout id isn't known until the CLI creates its own JSONL). Distinct
   * from `resumedFromConversationId` (resume flow) and `conversationId` on
   * `SessionResponse` (stable mobile deep-link alias, always === id for the
   * lifetime of a live PTY) — must never be written into either of those.
   */
  boundConversationId?: string;

  /**
   * Source conversation this session was FORKED from (`codex fork`). Distinct
   * from `resumedFromConversationId`: a resume continues one conversation, a
   * fork starts a second one whose history diverges from the source at the fork
   * point — and the source keeps its own owner, which is the entire point.
   */
  forkedFromConversationId?: string;

  /**
   * Multi-agent mode only. Per-session in-memory LRU of progress event ids
   * seen by the webhook receiver. Used to drop Temporal-replay duplicates
   * before they reach the WebSocket. See spec §7.1.
   */
  progressDedupeIds?: ProgressDedupeLRU;

  /** Multi-agent: current stage of the active turn (advisory; advisory wire field). */
  stage?: Stage | string;

  /** Multi-agent: ms since the session last emitted a stage transition. */
  stalledSinceMs?: number;

  /** Multi-agent: 1 or 2 when stage === "rework". */
  reworkAttempt?: number;

  /**
   * Multi-agent: id of the in-flight turn, or null when idle. Set when
   * `POST /api/sessions/:id/input` accepts a request; cleared by the webhook
   * receiver on stage=done or terminal_failure. Undefined in PTY mode.
   */
  currentTurnId?: string | null;

  /** Multi-agent: the flow, step and ending of the latest event that named them. */
  flow?: FlowRef;
  step?: StepRef;
  ending?: RunEnding;
  /** Multi-agent: the turn the latest progress event belonged to; a turn without one has not reported. */
  eventTurnId?: string;
  /** Multi-agent: the turn a cancel stopped; its later events are dropped when the streamer ended it. */
  stoppedTurnId?: string;

  /**
   * Multi-agent resume: stable identity of the underlying conversation
   * (the JSONL filename), distinct from `id` which is per-orchestrator-instance.
   * Undefined in PTY mode (PTY uses `resumedFromConversationId` instead).
   */
  conversationId?: string;
}

export interface DiscoveredProcess {
  pid: number;
  /**
   * Which agent this process is running. Discovery used to find only Claude, so
   * every consumer could assume it; a discovered Codex session must not be
   * reported — or adopted — as a Claude one.
   */
  provider: ProviderName;
  projectPath: string;
  projectName: string;
  branch: string;
  conversationId: string | null; // JSONL UUID extracted from --resume arg
  startedAt: Date;
  /** Set for a Claude teammate (`--agent-name` + `--team-name` in argv), which has no registry entry. */
  teammate?: { agentName: string; teamName: string };
  /** Claude's own turn state from its session registry; absent when it wrote none. */
  /** Claude: from its session registry. Codex: its rollout, then its tmux screen (`observedAt` set). */
  turnState?: {
    state: "idle" | "busy" | "shell" | "waiting" | "unknown";
    updatedAt: Date;
    observedAt?: Date;
    source?: "codex-rollout" | "codex-screen";
  };
  /** Claude Code's peer name from its session registry (what /rename sets); not unique. */
  peerName?: { name: string; source?: string; since?: number };
  /** Claude Code's peer inbox from its session registry; live only, never persisted. */
  peerMessaging?: { socketPath: string; protocol?: number };
}

// ─── WebSocket Messages ────────────────────────────────────────────

export interface AskOption {
  label: string;
  description: string;
  preview?: string;
  /**
   * Set on a screen-scraped card's two Claude Code rows, so a client need not
   * match their labels: `other` is "Type something." (free text), `chat` is
   * "Chat about this". A structured (JSONL) card lists neither row.
   */
  terminalRow?: "other" | "chat";
}

export interface AskQuestion {
  question: string;
  header: string;
  multiSelect: boolean;
  // Screen detection only: the picker showed a bracketed token we could not read
  // as a checkbox, so `multiSelect` is a refusal bucket, not a verified shape.
  // answersToKeystrokes writes nothing for it (#728).
  multiSelectUnverified?: boolean;
  options: AskOption[];
}

// A permission-gate option scraped from the rendered screen. `index` is the
// ACTUAL on-screen number (e.g. 2, 3), not a 1-based array index — gates can
// show "2. Yes / 3. No". Mobile answers by sending `${index}\r` via the
// existing /input { keys } route.
export interface PermissionOption {
  index: number;
  label: string;
  // Literal keystroke bytes that answer this option (e.g. "y\r", "2\r"), set by
  // the unstructured shell-prompt detector (detectShellPrompt). Authoritative
  // over `index` when present; absent for OSC-777 gates. Additive — old clients
  // ignore it and fall back to `${index}\r`.
  answerKeys?: string;
  // The line(s) the provider prints under the option, e.g. Codex's picker rows
  // (#1042). Display only. Additive — old clients ignore it and show the label.
  description?: string;
  // A multi-agent option whose answer may carry a note (it sends the work back).
  acceptsNote?: boolean;
}

// A user message the streamer submitted to the PTY. `ts` is epoch ms recorded
// at submit time.
export interface UserMessage {
  text: string;
  ts: number;
}

/**
 * Provider-neutral events a structured runner (codex app-server) reads straight
 * off the provider's own event stream, with no screen scraping. Additive. The
 * Claude PTY runner emits only the turn events, and only with `claudeTurnHooks`.
 */
export type SessionEvent =
  | { type: "turn_started"; turnId: string }
  | {
      type: "turn_completed";
      turnId: string;
      status: "completed" | "interrupted" | "failed";
      error?: string;
    }
  | { type: "agent_message_delta"; itemId: string; delta: string }
  | { type: "agent_message"; itemId: string; text: string }
  | { type: "error"; message: string; willRetry: boolean }
  /**
   * The prompt numbered `promptCount` (the value POST /input returned) is still
   * in the composer and started no turn, even after the streamer resent Enter.
   * Claude PTY sessions only. Answer with `{ keys: "\r" }` to retry.
   */
  | { type: "input_not_submitted"; promptCount: number };

export type WSMessage =
  // `seq` is a per-session monotonically increasing chunk counter (starts at
  // 1). Additive — old clients ignore it. Lets a client detect a stale chunk
  // delivered after a reconnect/replay race (seq not > its last-seen seq for
  // this session) instead of trusting raw WS arrival order.
  | { type: "terminal_output"; sessionId: string; data: string; seq?: number }
  | ({
      type: "session_update";
      session?: SessionResponse;
      sessionId?: string;
      // Multi-agent additive fields. Existing clients ignore these.
      turnId?: string;
      stage?: Stage | string;
      stalledSinceMs?: number;
      reworkAttempt?: number;
    } & RunRelay)
  /**
   * Agent phase changed within a running turn. Scoped to that session's
   * subscribers, like terminal_output and user_message.
   *
   * A minimal frame rather than a SessionResponse copy, deliberately:
   * managedToResponse recomputes `elapsedMs` from `new Date()` on every call
   * for a live session, so a session copy would differ on every tick whether
   * or not the phase changed — and a client that merges frames would get a
   * fresh object identity several times a second, re-rendering every consumer
   * for the whole turn.
   *
   * `phase` is always present and is `null` when there is no phase. Absence
   * must never carry meaning: clients merge session state, and a merge cannot
   * express a removed key, so an omitted field would keep its previous value
   * and the indicator would latch on a finished turn.
   */
  | {
      type: "session_phase";
      sessionId: string;
      phase: AgentPhase | null;
      updatedAt: string; // ISO 8601
    }
  /**
   * A normalized provider event (see SessionEvent). Scoped to the session's
   * subscribers. `seq` is a per-session counter starting at 1, so a client can
   * order frames and detect a gap. Additive: terminal_output and every other
   * message are unchanged, and a client that does not know this type ignores it.
   */
  | {
      type: "session_event";
      sessionId: string;
      seq: number;
      event: SessionEvent;
      at: string; // ISO 8601
    }
  /**
   * The composer's predicted next prompt changed. Scoped to the session's
   * subscribers and minimal like `session_phase`. `text` is always present and
   * `null` means cleared — absence must never carry meaning.
   */
  | {
      type: "prompt_suggestion";
      sessionId: string;
      text: string | null;
      updatedAt: string; // ISO 8601
    }
  | { type: "session_list"; sessions: readonly SessionResponse[] }
  | { type: "conversation_event"; sessionId: string; line: string }
  // Additive batched variant: one message carries all lines from a single
  // watcher read. Old clients ignore it and rely on conversation_event.
  // `seqs`, when present, is parallel to `lines`: seqs[i] is the message_index
  // (offset-index seq) of lines[i], or null for a non-message line. Additive —
  // old clients ignore it.
  | { type: "conversation_events"; sessionId: string; lines: string[]; seqs?: (number | null)[] }
  // A conversation's cached row advanced. Emitted after the cache write for a
  // live external (non-PTY) tail so list rows can refresh without polling
  // ?refresh=1. Additive — old clients ignore it.
  | {
      type: "conversation_updated";
      conversationId: string;
      messageCount: number;
      lastActivity: string;
      ownership: "external" | "managed";
      // Set when the push is a liveness change of the process behind this
      // conversation (it appeared or exited) rather than new transcript lines.
      // Absent on a line-driven push. Additive — old clients ignore it.
      processLiveness?: "alive" | "gone";
    }
  // What an external session says about its own turn changed between two
  // discovery sweeps. Same value as the session row's `externalTurn`; `null`
  // means the evidence is gone. Not sent when the process appears or exits:
  // `conversation_updated` covers that. Additive — old clients ignore it.
  | {
      type: "external_turn_changed";
      conversationId: string;
      externalTurn: ExternalTurn | null;
    }
  // A parent conversation's sub-agent count, or how many still run, changed.
  // Both are always full counts (never a delta) so a missed frame is corrected
  // by the next. `total` is the `total` of `GET /api/conversations?parent=<parentId>`
  // and `active` its rows with `subagentActive: true`; a drop in `active` means
  // stopped, not succeeded. Additive — old clients ignore it.
  | {
      type: "subagents_changed";
      parentId: string;
      total: number;
      active: number;
      updatedAt: string;
    }
  // Structured interactive prompt (AskUserQuestion). Old clients ignore it.
  | { type: "question"; sessionId: string; toolUseId: string; questions: AskQuestion[] }
  | { type: "question_cancelled"; sessionId: string; toolUseId: string }
  // Permission gate (OSC 777). Additive; old clients ignore it. `options`/`cursor`
  // are scraped from the rendered screen and may be absent if not yet painted.
  | ({
      type: "permission";
      sessionId: string;
      prompt?: string;
      detail?: string;
      options: PermissionOption[];
      cursor?: number;
      /**
       * Cursor-stripped identity of this gate (permissionGateKey). Echoed
       * verbatim, as an opaque token, to POST /:id/permission/answer. Always
       * present when the server has that route — its absence is how a client
       * detects an older server and falls back to POST /:id/input.
       */
      contentKey: string;
      /**
       * Server-owned id of THIS gate instance. contentKey is content-derived
       * and cannot tell two consecutive identical gates apart; gateId can.
       * Echoed as an opaque token to POST /:id/permission/answer, which refuses
       * an answer whose gateId is not the pending instance. Additive: clients
       * that omit it fall back to contentKey-only identity.
       */
      gateId: string;
    } & RunRelay)
  | { type: "permission_cancelled"; sessionId: string }
  // Unicast reply to a client's `hold_session` frame, echoed to the requesting
  // socket only (not broadcast). `applied` distinguishes an immediate hold
  // from a latch armed for the next running -> waiting_input edge, so the
  // client can navigate on `ok` without waiting for the PTY to actually exit
  // (which may be arbitrarily far off for `armed`). Additive; old clients
  // ignore it.
  | {
      type: "hold_session_result";
      sessionId: string;
      ok: boolean;
      applied?: "held" | "armed" | "grace";
      reason?: "permission_denied" | "unknown_when" | "no_session";
    }
  | PromptEvent
  | PromptSnapshot
  | { type: "ping"; ts: number }
  // Ground-truth user message: the streamer wrote this text to the PTY, so the
  // client can positively identify user-owned output instead of parsing the
  // `❯ <text>` transcript line heuristically. Additive; old clients ignore it.
  | { type: "user_message"; sessionId: string; text: string; ts: number }
  // `seq` is the sender's last-emitted terminal_output seq at replay time (or
  // absent if no chunk has been emitted yet), so a resubscribing client can
  // baseline lastSeq before trusting subsequent terminal_output chunks.
  | {
      type: "terminal_replay";
      sessionId: string;
      lines: string[];
      userMessages?: UserMessage[];
      seq?: number;
      // The geometry these lines were rendered at. A TUI addresses rows
      // absolutely within the viewport, so a client decoding the replay at a
      // different size resolves those moves to the wrong rows. Additive: absent
      // means the spawn defaults, which is what an older client assumed anyway.
      cols?: number;
      rows?: number;
      // How many leading entries of `lines` were drawn before the render
      // terminal's last full clear (ESC[2J / ESC[3J); the rest is what has been
      // drawn since. Claude Code clears its scrollback mid-turn, so without the
      // kept rows a replay could hold one screen of history. Additive: absent
      // means 0 — every line is on the current screen, as an older client
      // already assumed.
      archivedLineCount?: number;
    }
  // A live session's PTY was resized. Broadcast so every subscriber re-bases
  // its decoder; only something attached asks for this, so it is rare.
  | { type: "terminal_resize"; sessionId: string; cols: number; rows: number }
  | { type: "session_ready"; session: SessionResponse }
  // Multi-agent additive variants. Old clients ignore unknown types.
  | ({
      type: "agent_output";
      sessionId: string;
      turnId: string;
      /** The step's role when the event names one; otherwise worker, reviewer or signoff. */
      role: string;
      content: string;
      partial?: boolean;
      reviewerOverruled?: boolean;
      stage?: Stage | string;
      reworkAttempt?: number;
    } & RunRelay)
  | ({
      type: "turn_failure";
      sessionId: string;
      turnId: string;
      reason: string;
    } & RunRelay)
  | { type: "cache_ready" }
  | { type: "scan_progress"; scanned: number; total: number }
  // Cache-integrity drift alert (server-level, no sessionId). Broadcast on
  // raise/severity-change and unicast to a client on WS open while pending.
  // Old clients ignore unknown types. See cacheIntegrityMonitor.ts.
  | {
      type: "cache_alert";
      fingerprint: string;
      severity: "high" | "low";
      missingCount: number;
      totalRows: number;
      detectedAt: string;
      sample: { id: string; title?: string }[]; // first 20
    }
  | { type: "cache_alert_resolved"; fingerprint: string; action: CacheAlertResolveAction }
  // Host pressure (server-level, no sessionId). Broadcast on level change and
  // unicast on WS open while currently warned. Additive; old clients ignore it.
  | {
      type: "host_pressure";
      level: HostPressureLevel;
      reasons: HostPressureReason[];
      liveAgents: number;
      updatedAt: string;
      /** Additive: Node `process.platform` of the host. Old clients ignore it. */
      os?: HostPressureOs;
    }
  | { type: "host_pressure_cleared"; updatedAt: string }
  | { type: "run_request_changed"; requestId: string }
  // The shared saved-items list changed; clients refetch when `revision` is
  // newer than theirs. Additive; old clients ignore it.
  | { type: "saved_items_changed"; revision: number };

/** Coarse host-starvation level pushed on `host_pressure`. Never `ok` on the wire. */
export type HostPressureLevel = "elevated" | "critical";

/** Why the host is starved, worst-first. Enum, not English. */
export type HostPressureReason = "memory" | "event_loop" | "load" | "agents";

/** Host OS for client advice. win32 covers 32- and 64-bit Windows. */
export type HostPressureOs = "darwin" | "linux" | "win32";

/** The four cache-integrity resolution actions (POST /api/cache/alert/resolve). */
export type CacheAlertResolveAction = "prune_all" | "prune_selected" | "ignore" | "reset_rescan";

// ─── REST Response Shapes ──────────────────────────────────────────

export type ServerWarmupState = "startup" | "cache_reset" | "conversation_refresh";

export interface ServerWarmingUpResponse {
  error: "Server is warming up";
  code: "SERVER_WARMING_UP";
  warmupState: ServerWarmupState;
}

/**
 * What a multi-agent frame relays from the worker's event, field for field,
 * when the event carries it. The streamer holds no step vocabulary of its own.
 */
export type RunRelay = { flow?: FlowRef; step?: StepRef; ending?: RunEnding };

export interface InputNotSubmitted {
  promptCount: number;
  /** ISO time the streamer gave up on the submit. */
  at: string;
}

export interface SessionResponse {
  /** True for a multi-agent session, which has no terminal. Absent for a PTY one. */
  multiAgent?: boolean;
  /**
   * Multi-agent only: the turn in flight, or null when none is. Absent for a PTY session.
   * Set while a sign-off card is up too, when the status is waiting_input.
   */
  currentTurnId?: string | null;
  /** Multi-agent only: the latest flow, step and ending the worker named. */
  flow?: FlowRef;
  step?: StepRef;
  ending?: RunEnding;
  isSubagent?: boolean;
  parentConversationId?: string | null;
  id: string; // JSONL UUID
  conversationId: string; // alias for id — mobile uses this to build deep-link URLs
  provider?: ProviderName;
  projectId?: string; // Stable identity into the projects table (added during migration).
  status: SessionStatus;
  projectPath: string;
  /** Extra directories the session was spawned with. Omitted when there are none. */
  additionalPaths?: string[];
  projectName: string;
  branch: string;
  lastOutput: string;
  elapsedMs: number;
  promptCount: number;
  startedAt: string;
  completedAt: string | null;
  ptyAttached: boolean; // true when a live PTY is spawned for this session
  /**
   * Process-lifetime axis, orthogonal to `status` (C1).
   *
   * `status` answers "what is the agent doing" (running / waiting_input /
   * idle); `lifecycle` answers "does this process still exist and do we own
   * it". They were conflated before: `idle` meant finished, killed-to-save-
   * resources, and externally-discovered all at once, so a client could not
   * tell a completed session from one we terminated.
   *
   * Additive and optional — `ptyAttached` keeps its meaning (=== "attached"),
   * so a client that ignores this behaves exactly as it did before. `"starting"`
   * is additive in the same way: a session we hold no PTY for and have observed
   * no exit for reports it instead of the `"completed"` it used to, so a client
   * can tell "not attached yet" from "ended" (tb-mobile #508).
   */
  /**
   * How `status` was derived and how far to trust it (C3). Additive: `status`
   * keeps its exact meaning, so a client ignoring these behaves as before.
   * An `inferred` confidence means a timer expired and we assumed — not that
   * anything in the stream confirmed the state.
   */
  statusSource?: StatusSource;
  statusConfidence?: StatusConfidence;
  statusUpdatedAt?: string; // ISO 8601
  lifecycle?: SessionLifecycle;
  /** How `lifecycle` was determined, so stale values are visible not implied. */
  lifecycleSource?: "spawn" | "exit" | "probe" | "reconcile";
  lifecycleUpdatedAt?: string; // ISO 8601
  /**
   * ADDITIVE (plan Phase 5). What a recovered session was doing when the
   * streamer stopped it, so a client can say "interrupted mid-response" instead
   * of the `idle` its `status` is forced to report — a stub holds no PTY, and a
   * novel SessionStatus value would be dropped by `?status=` filtering on
   * already-shipped clients. Present only on rows whose `status_source` was
   * `shutdown`; older clients ignore it.
   */
  interruptedStatus?: "running" | "waiting_input";
  failureReason?: string;
  pid?: number;
  sessionName?: string;
  model?: string;
  /**
   * Reasoning-effort tier scraped from the live PTY status line (e.g. "high").
   * Live sessions only — absent for historical/resumable conversations.
   */
  effort?: string;
  /**
   * Active permission mode from the live PTY status line (e.g. "accept edits on").
   * Live sessions only.
   */
  permissionMode?: string;
  /**
   * Agent phase within a running turn, scraped from the rendered PTY screen.
   *
   * NOT optional, and always serialised — `null` when there is no phase. A
   * client that merges session frames (`{...prev, ...next}`) cannot express a
   * removed key, so an omitted field would keep its previous value and the
   * indicator would latch on a finished turn. That is the bug tb-mobile PR #647
   * shipped; absence must never carry meaning here.
   *
   * Consequently this must NOT be moved into the `...(x != null && { x })`
   * guard block in managedToResponse: `!= null` catches null and undefined
   * alike and would convert an explicit clear back into absence.
   */
  subStatus: AgentPhase | null;
  /**
   * Claude Code's predicted next prompt, or `null`. Always serialised, never
   * omitted — a merging client cannot express a removed key, so an absent
   * field would keep a stale suggestion on screen. Do not move it into a
   * `...(x != null && { x })` block.
   */
  promptSuggestion: string | null;
  /** See ManagedSession.inputNotSubmitted. Always serialised, like promptSuggestion. */
  inputNotSubmitted: InputNotSubmitted | null;
  /**
   * The session holds an `open` or `updated` prompt: it is waiting on the user
   * even while `status` stays `running` (a gate held open mid-turn, #962).
   * Prompt frames reach only the session's subscribers; this is how a list
   * screen sees the block. A change is broadcast to every client as a
   * `session_update`. Always `false` for external and historical sessions.
   * Additive: older streamers omit it.
   */
  hasOpenPrompt: boolean;
  /**
   * The prompts behind `hasOpenPrompt`, on `GET /api/sessions` only, so a list
   * screen can show and answer one without subscribing. Same shape as
   * `prompt_snapshot.prompts`, limited to `open` and `updated`; answer with
   * `POST /api/sessions/:id/prompt/answer`. Omitted when there are none.
   */
  pendingPrompts?: Prompt[];
  account?: string;
  messageCount?: number;
  preview?: string;
  firstMessageText?: string;
  firstMessageAt?: string;
  lastMessageText?: string;
  lastMessageAt?: string;
  /**
   * Who wrote `lastMessageText`. Set on live (managed) rows only, refreshed from
   * transcript lines as they arrive. Additive; older clients ignore it.
   */
  lastMessageRole?: "user" | "assistant";
  lastActivityAt?: string;
  filePath?: string;
  resumedFromConversationId?: string;
  /** See `ManagedSession.forkedFromConversationId`. Additive; older clients ignore it. */
  forkedFromConversationId?: string;
  /** See `ManagedSession.boundConversationId` — never repurposes `conversationId`. */
  boundConversationId?: string;
  /**
   * Who owns the underlying process. Additive — older clients ignore it, and it
   * deliberately does NOT introduce a new `status` value: `VALID_STATUSES`
   * rejects unknown values in `?status=` and the store drops sessions outside
   * the requested set, so a new status string would make these sessions vanish
   * from already-shipped apps.
   *   managed    — this streamer spawned and holds the PTY
   *   external   — a process we discovered but do not own (read-only)
   *   historical — a cached conversation, no process known
   */
  ownership?: SessionOwnership;
  /**
   * Whether the process is believed to be running. Only ever "alive" when
   * discovery actually saw it; never guessed from file activity.
   */
  processLiveness?: ProcessLiveness;
  /**
   * INFERRED from JSONL writes, never authoritative: "active_writing" means the
   * transcript grew recently, which cannot distinguish a generating agent from
   * one blocked on a permission gate (gates are screen-only). Absent for
   * sessions we own — their `status` is the authoritative signal.
   */
  activity?: SessionActivity;
  /**
   * See `ExternalTurn`. Set on external sessions with turn evidence (Claude's
   * registry) and on every external Codex session; `null` everywhere else, so a
   * client that merges session frames drops a stale value instead of keeping it.
   */
  externalTurn?: ExternalTurn | null;
  /**
   * Claude Code's peer name (`/rename`, or the name it derived), last seen in its
   * session registry; kept after the process exits. Not unique across sessions.
   */
  peerName?: string;
  /** `user` when set with /rename, `derived` when Claude Code chose it. */
  peerNameSource?: string;
  /**
   * `peerMessaging` flag, Claude sessions only: whether another session can message
   * this one now (a live peer socket and a peer protocol version we have checked).
   */
  canMessage?: boolean;
  /** What the CLI's @ picker inserts: `@name`, or `@"name"` when not a bare word. */
  peerMention?: string;
  /** `uds:<socket path>`: unique, unlike the name, so use it when names collide. */
  peerAddress?: string;
}

/**
 * What an outside agent says about its own turn. Always `inferred`, and
 * additive: `status` stays `idle`, because `running` changes what a client lets
 * the user do with a session this streamer does not own.
 *
 * `claude-registry`: Claude's session registry (`idle` / `busy` / `shell`, and
 * `waiting` when stopped on the user). A `busy` was seen 6.7 h old, so a client
 * must weigh `updatedAt`.
 * `codex-rollout`: the root `task_started` / `task_complete` / `turn_aborted`
 * lines of the rollout the pid holds open (`idle` / `busy` / `unknown`); a start
 * with no end and a rollout silent past `CODEX_TURN_STALE_MS` is `unknown`.
 * `codex-screen`: the session's tmux pane, read with `capture-pane` when it
 * proves a different state than the rollout: the footer's `Ready`, the
 * `Working … esc to interrupt` timer, or a card stopped on the user (`waiting`,
 * which the rollout cannot show: it writes nothing for an approval).
 */
export interface ExternalTurn {
  state: "idle" | "busy" | "shell" | "waiting" | "unknown";
  /** When the evidence was written; for `unknown`, when it was looked for. */
  updatedAt: string; // ISO 8601
  /** When the streamer read the evidence. Codex only. */
  observedAt?: string;
  source: "claude-registry" | "codex-rollout" | "codex-screen";
  confidence: "inferred";
}

export type SessionOwnership = "managed" | "external" | "historical";
export type ProcessLiveness = "alive" | "gone" | "unknown";

export interface SessionActivity {
  state: "active_writing" | "quiet";
  lastEventAt: string;
  source: "jsonl";
}

export interface ConversationListResponse {
  conversations: unknown[];
  hasMore: boolean;
  offset: number;
  total: number;
}

// ─── Sessions Pagination ───────────────────────────────────────────

export type SessionSortKey = "startedAt" | "lastActivityAt" | "projectName" | "status";
export type SortOrder = "asc" | "desc";

export interface SessionListPage {
  /** Response copies, like `SessionStore.list()` — see the note there. */
  sessions: readonly Readonly<SessionResponse>[];
  nextCursor: string | null;
  total: number;
}

export interface SessionListQuery {
  limit: number;
  cursor?: string;
  sortBy: SessionSortKey;
  order: SortOrder;
  status?: SessionStatus[];
}

// Decoded cursor payload. `k` is the value of the chosen sort key for the
// last item on the previous page; `id` is the tiebreaker.
export interface SessionCursor {
  k: string | number;
  id: string;
}

// ─── Configuration ─────────────────────────────────────────────────

export interface ServerConfig {
  port: number;
  host?: string;
  apiKey?: string;
  /** 'cli' when --api-key was passed; rotation persists in-memory only and reverts on restart */
  apiKeySource?: "config" | "cli";
  localNoAuth?: boolean;
  /**
   * Unix socket path (named pipe on Windows) for the relay ingress listener.
   * Unset = no listener. Requests accepted on it are end-to-end-encrypted only.
   */
  relayIngressPath?: string;
  /** Relay tunnel endpoint (`wss://…/tunnel`). Falls back to `relay_url` in server.yaml. */
  relayUrl?: string;
  /** The relay's X25519 public key, base64url. Falls back to `relay_public_key`. */
  relayPublicKey?: string;
  verbose?: boolean;
  // Also log the menubar app's HEALTHY /healthz polls (default: false — they are
  // ~17 280 lines/day and carry nothing). A menubar request that is not a
  // healthy /healthz poll is logged regardless; see src/api/app.ts.
  logMenubarRequests?: boolean;
  browseRoot?: string;
  publicUrl?: string;
  browserCors?: string;
  disableDb?: boolean;
  scanProfiles?: Array<{
    id: string;
    label: string;
    configDir: string;
    enabled: boolean;
    emoji: string;
  }>;
  codexRoots?: string[]; // paths to codex sessions dirs; empty array disables codex scanning
  cursorRoots?: string[]; // paths to Cursor project dirs; empty array disables cursor scanning
  copilotRoots?: string[]; // paths to Copilot session-state dirs (or the Copilot home above); empty array disables copilot scanning
  grokRoots?: string[]; // Grok Build homes (`GROK_HOME` / ~/.grok); empty array disables grok-build scanning
  // false forces every ConversationScanner to run in-memory (persistent: false)
  // instead of the scanner package's shared default SQLite index at
  // ~/.config/threadbase-scanner/index.db. That index isn't scoped by
  // scanProfiles, so multiple StreamerServer instances (e.g. test servers)
  // see each other's — and any real serve instance's — indexed conversations.
  // Default true (real serve usage keeps the persistent index).
  scannerPersistent?: boolean;
  // Skip the startup cache warm-up scan (default false — real servers warm up).
  //
  // A test hook, and specifically a flake fix. `listen()` kicks off a full scan
  // of every conversation on the machine, and `close()` awaits it so a post-scan
  // cache write can't hit a closed database. On a loaded machine that scan takes
  // tens of seconds against a developer's real ~/.claude/projects, so any test
  // that constructs a server pays it twice (listen + close) and can overrun the
  // vitest timeout — measured at 34s for a single close() during a full-suite
  // run. Tests that never read conversation data should set this.
  //
  // The cache and repositories are still opened; only the scan and its
  // dependent cache writes are skipped, so /api/conversations serves an empty
  // cache rather than throwing.
  skipStartupWarmup?: boolean;
  /**
   * Which engine answers `/api/search`: `auto` reads the full-text index once it
   * is complete and the in-memory engine until then or when a query throws;
   * `fts` never falls back (503 while the index is unavailable); `memory` never
   * reads the index. `search_engine:` in server.yaml; default `auto`.
   */
  searchEngine?: SearchEngine;
  ptyGracePeriodMs?: number; // ms to wait after WS disconnect before killing PTY (default 270000, 4.5 minutes); 0 disables the auto-hold timer (explicit hold_session still works)
  /**
   * Re-start interrupted sessions at boot instead of listing them for the user
   * to tap (plan Phase 7). A boolean here rather than the tri-state the loader
   * returns: by the time a ServerConfig is built the "never asked" case has
   * already resolved to false. Precedence: explicit here → `auto_resume_on_boot`
   * in server.yaml → false. Never enabled implicitly — it is the one setting
   * that starts an agent nobody asked for in that moment.
   */
  autoResumeOnBoot?: boolean;
  cacheDir?: string;
  // Path to the authoritative session registry. Defaults to runtime.db beside
  // server.yaml (THREADBASE_CONFIG_DIR aware) — never under cacheDir, which a
  // reset-and-rescan is allowed to delete.
  runtimeDbPath?: string;
  tailSize?: number;
  directoryScanDebounceMs?: number; // trailing debounce before flagging the scanner stale on directory events (default 1000)
  defaultSystemPrompt?: string; // prepended to every PTY session's --system-prompt; overrides the built-in default
  // Codex has no --system-prompt flag — the only injection point is the
  // positional [PROMPT] argument, which Codex treats as the opening turn
  // rather than a system-level instruction. Off by default so a fresh Codex
  // session never gets an uninvited first message; enable to send the built
  // system prompt (+ browse-root boundary + client prompt) that way anyway.
  //
  // LEGACY EXPLICIT OVERRIDE, not a second source of truth: this is the same
  // bit as featureFlags.codexSystemPrompt (see src/feature-flags.ts) and, when
  // set, outranks every other source. It predates the flag registry and is kept
  // so embedders and tests that set it directly keep working.
  codexSystemPromptEnabled?: boolean;
  // Feature-flag values from the CLI (`--feature <id=bool>`). Outranked by the
  // matching env var and by codexSystemPromptEnabled above; outranks
  // feature_flags: in server.yaml. See resolveFeatureFlags().
  featureFlags?: FeatureFlagValues;
  defaultPermissionMode?: PermissionMode; // Claude Code --permission-mode for spawned PTY sessions (default "acceptEdits")
  defaultModel?: string; // Claude Code --model for spawned PTY sessions (default "sonnet")
  defaultEffort?: EffortLevel; // Claude Code --effort for spawned PTY sessions (default "low")
  claudeFlags?: ClaudeFlagValues; // allowlisted Claude CLI flags appended to every spawn (see src/claude-flags.ts)
  claudeExtraArgs?: string; // free-text argv appended after claudeFlags; unvalidated escape hatch
}

// ─── PTY Manager ───────────────────────────────────────────────────

export interface PTYManagerOptions {
  onOutput?: (sessionId: string, data: string) => void;
  onStatusChange?: (session: ManagedSession) => void;
  onReady?: (session: ManagedSession) => void;
  // Fired when a permission gate opens (gate !== null, scraped from the rendered
  // screen) or closes (gate === null). Detected live from the PTY stream (OSC
  // 777 + rendered options) — not JSONL. Additive; absent in tests that omit it.
  onPermissionChange?: (
    sessionId: string,
    gate: {
      prompt?: string;
      detail?: string;
      options: PermissionOption[];
      cursor?: number;
    } | null,
    occurrenceId?: string,
  ) => void;
  /**
   * Fired when the agent's phase within a running turn changes, including to
   * `null` at turn end. Additive; absent in tests that omit it.
   *
   * Deliberately NOT routed through onStatusChange, even though that callback
   * already exists and is already relayed across the pty-host boundary. Its
   * handler writes a DB row per invocation with no same-status guard, refreshes
   * the scanner index, broadcasts globally, and pokes the APNs and push
   * notifiers — machinery built for a handful of transitions per session, not
   * for a signal that can fire every SCRAPE_THROTTLE_MS.
   *
   * The server must broadcast this to that session's subscribers only
   * (wsHub.broadcastToClients), as a minimal frame rather than a SessionResponse
   * copy: managedToResponse recomputes elapsedMs on every call, so a session
   * copy would differ every tick and re-render every client consumer of that
   * session for the whole turn.
   */
  onPhaseChange?: (sessionId: string, phase: AgentPhase | null) => void;
  /** Fired by a structured runner for each normalized provider event, and by the Claude PTY runner for turn starts and ends under `claudeTurnHooks`. Additive. */
  onSessionEvent?: (sessionId: string, event: SessionEvent) => void;
  // Fired when the composer's dim next-prompt suggestion appears, changes or is
  // cleared (`null`). Change-guarded like onPhaseChange: the scrape runs per chunk.
  onPromptSuggestionChange?: (sessionId: string, text: string | null) => void;
  // Fired when an AskUserQuestion menu is detected on the rendered screen (before
  // the JSONL tool_use block flushes). The server de-dupes against the JSONL path.
  onLiveQuestion?: (sessionId: string, questions: AskQuestion[], occurrenceId?: string) => void;
  // Fired when a previously-detected AskUserQuestion screen menu disappears (the
  // user answered it and Claude's prompt marker is back). Lets the server clear
  // the pending question so an answered menu doesn't linger or re-appear.
  onLiveQuestionGone?: (sessionId: string) => void;
  // Fired when a user message is actually submitted to the PTY (after the
  // paste/submit write, including the queued-input flush). Ground truth for
  // user-owned output — not fired for raw keystrokes (sendKeys).
  onUserMessage?: (sessionId: string, text: string, ts: number) => void;
  logger?: import("./logger").Logger;
}

export interface StartSessionOptions {
  projectPath: string;
  /**
   * Directories beyond `projectPath` the agent may work in, already resolved
   * under the browse root. Spawned as `--add-dir`. Absent or empty means none.
   */
  additionalPaths?: string[];
  projectName?: string;
  branch?: string;
  /**
   * Provider-side id to resume from, when it differs from `sessionId`. Codex
   * keys a fresh session by a local placeholder UUID and only learns its real
   * rollout id once it writes the file, so resuming needs the rollout id in
   * argv while the session keeps the placeholder the client navigated to.
   * Absent means "resume by the session id", which is what every Claude session
   * does — PTYManager ignores this field entirely.
   */
  resumeId?: string;
  permissionMode?: PermissionMode;
  model?: string;
  effort?: EffortLevel;
  claudeFlags?: ClaudeFlagValues;
  claudeExtraArgs?: string;
}

export interface StartForkSessionOptions {
  /**
   * Provider-side id of the conversation to fork FROM (for Codex, the rollout
   * id — never a local placeholder). The forked session gets its own id; the
   * two identities are deliberately kept distinct.
   */
  forkFromId: string;
  projectPath: string;
  /**
   * Directories beyond `projectPath` the agent may work in, already resolved
   * under the browse root. Spawned as `--add-dir`. Absent or empty means none.
   */
  additionalPaths?: string[];
  projectName?: string;
  branch?: string;
}

export interface StartFreshSessionOptions {
  projectPath: string;
  /**
   * Directories beyond `projectPath` the agent may work in, already resolved
   * under the browse root. Spawned as `--add-dir`. Absent or empty means none.
   */
  additionalPaths?: string[];
  projectName?: string;
  branch?: string;
  systemPrompt?: string;
  permissionMode?: PermissionMode;
  model?: string;
  effort?: EffortLevel;
  claudeFlags?: ClaudeFlagValues;
  claudeExtraArgs?: string;
}

// ─── Session Runner ────────────────────────────────────────────────

// Provider-neutral subset of PTYManager's public surface that
// LiveSessionManager delegates to. Each provider (claude-code, codex-cli,
// ...) implements this against its own process-management mechanics.
export interface SessionRunner {
  start(sessionId: string, options: StartSessionOptions): Promise<ManagedSession>;
  startFresh(options: StartFreshSessionOptions): Promise<ManagedSession>;
  /**
   * Start an independent continuation of `forkFromId`. Optional: a runner
   * without a native fork verb 501s at LiveSessionManager rather than silently
   * resuming the source.
   */
  startFork?(options: StartForkSessionOptions): Promise<ManagedSession>;
  sendInput(sessionId: string, input: string): number;
  sendKeys(sessionId: string, keys: string): void;
  sendRawKeys(sessionId: string, keys: string): void;
  /**
   * Resize the session's PTY. A no-op for a session this runner does not own,
   * so a caller racing a session's exit does not have to guard the call.
   *
   * Sessions still SPAWN at the fixed `PTY_COLS`/`PTY_ROWS`: those are the size
   * every headless consumer (mobile's VirtualTerminal, the replay ring buffer)
   * assumes, and nothing here changes that default. This exists for an attached
   * local terminal, which has a real size of its own and is the only caller
   * that can know it.
   */
  resize(sessionId: string, cols: number, rows: number): void;
  cancel(sessionId: string): void;
  killPid(pid: number): void;
  /** `cause` names who asked, for the pty-host's log; runners that own the PTY directly ignore it. */
  putOnHold(sessionId: string, signal?: NodeJS.Signals, cause?: string): void;
  /**
   * New raw transcript lines for a session this runner owns. A runner whose
   * transcript carries an end-of-turn line settles a still-`running` turn from
   * it, as a supplement to its PTY signal. Optional: the others have no such line.
   */
  settleFromTranscript?(sessionId: string, lines: string[]): void;
  getOutput(sessionId: string): string;
  getOutputLines(sessionId: string, maxLines: number): Promise<string[]>;
  /**
   * What `terminal_replay` sends: rows kept from before the screen's last full
   * clear, then `maxLines` of the rows since. Optional so a runner that has no
   * archive (and every test double) still satisfies the interface; callers fall
   * back to getOutputLines with nothing archived.
   */
  getReplayLines?(sessionId: string, maxLines: number): Promise<ReplayLines>;
  // Recorded user messages submitted to the PTY, oldest-first. Empty for an
  // unknown session. Sourced by terminal_replay so a re-subscribing client can
  // reconcile ground-truth ownership without the live user_message stream.
  getInputHistory(sessionId: string): UserMessage[];
  // OS pid of the live agent process, or null if this runner doesn't own the
  // session. Recorded in the durable session registry so a later streamer run
  // can probe whether the process outlived it.
  getPid(sessionId: string): number | null;
  getSession(sessionId: string): ManagedSession | null;
  hasSession(sessionId: string): boolean;
  listSessions(): ManagedSession[];
  dispose(): void;
}

export const SEARCH_ENGINES = ["auto", "fts", "memory"] as const;
export type SearchEngine = (typeof SEARCH_ENGINES)[number];
