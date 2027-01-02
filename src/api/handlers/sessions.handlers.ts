import { createHash, randomUUID } from "crypto";
import type { EventEmitter } from "events";
import { existsSync } from "fs";
import type { IncomingMessage, ServerResponse } from "http";
import { homedir } from "os";
import { basename, dirname, join } from "path";
import { setTimeout as sleep } from "timers/promises";
import type { WebSocket } from "ws";
import { z } from "zod";
import type { AgentClient } from "../../agent/agent-client";
import type { AgentConfig } from "../../agent/agent-config";
import type { ConversationWriter } from "../../agent/conversation-writer";
import { AgentErrorCode, agentErrorResponse } from "../../agent/errors";
import type { FlowCatalogue } from "../../agent/flow-catalogue";
import { handleEndAgentSession } from "../../agent/handle-end-agent-session";
import {
  handleGetAttempt,
  handleGetRun,
  type RunStateDeps,
  refreshOpenRuns,
  registerOpenRuns,
} from "../../agent/handle-run-state";
import { handleSendAgentInput } from "../../agent/handle-send-agent-input";
import { handleStartAgentSession } from "../../agent/handle-start-agent-session";
import { handleStopAgentRun } from "../../agent/handle-stop-agent-run";
import { bestEffort, closeSignoffGate, endSignoffPrompt } from "../../agent/signoff-prompt";
import {
  BrowsePathNotFoundError,
  dropCoveredPaths,
  resolveAdditionalPaths,
  resolveBrowsePath,
} from "../../browse";
import type { ClaudeFlagValues, EffortLevel, PermissionMode } from "../../claude-flags";
import { listClaudeSkills } from "../../claude-skills";
import type { ConversationCache } from "../../conversation-cache";
import type { createPool } from "../../db";
import type { AgentRunsRepository } from "../../db/repositories/agent-runs.repository";
import type { SessionPeerNamesRepository } from "../../db/repositories/session-peer-names.repository";
import { recordUpload } from "../../db/upload-records";
import { MAX_UPLOAD_RECORD_BYTES } from "../../e2ee/record";
import type { ExternalTailManager } from "../../external-tails";
import { handoffArgv } from "../../handoff/command";
import { readHandoffConfig } from "../../handoff/config";
import {
  cmdShimUnsafe,
  installedTerminal,
  launchAgentInTerminal,
  launchTerminal,
  tmuxHasClient,
} from "../../handoff/terminal";
import {
  HANDOFF_ATTACH_COMMAND,
  HANDOFF_TMUX_SESSION,
  openTmuxWindow,
  probeTmux,
} from "../../handoff/tmux";
import { isPidAlive } from "../../lifecycle/process-liveness";
import { INPUT_LOCKED_MESSAGE, type LiveSessionManager } from "../../live-session-manager";
import type { Logger } from "../../logger";
import { MUSE_ACTIVE_WRITER_CODE } from "../../muse-runner";
import { locateProviderExe } from "../../platform";
import { discoverClaudeProcesses } from "../../process-discovery";
import {
  CLAUDE_CODE_PROVIDER,
  CODEX_CLI_PROVIDER,
  COPILOT_PROVIDER,
  CURSOR_PROVIDER,
  canonicalizeProviderName,
  coerceProviderForRunner,
  GROK_BUILD_PROVIDER,
  isProviderName,
  MUSE_PROVIDER,
  type ProviderName,
} from "../../providers";
import { buildSpawnEnv } from "../../pty-manager";
import { PTY_COLS, PTY_ROWS } from "../../pty-shared";
import { rateLimitKey } from "../../relay/ingress";
import type { ScannerManager } from "../../scanner-manager";
import { HandoffSessionSchema } from "../../schemas/handoffSession.schema";
import { type Prompt, type PromptAnswer, PromptAnswerSchema } from "../../schemas/prompt.schema";
import {
  AdditionalPathsSchema,
  isAgentStartBody,
  MAX_ADDITIONAL_PATHS,
} from "../../schemas/sessionStart.schema";
import type { ResumeFailure, ResumeOutcome } from "../../server";
import type { PendingPermission, PendingQuestion } from "../../server-wiring";
import { classifyConversationFile } from "../../services/conversations/classification";
import {
  type PromptAdapterResult,
  type PromptAnswerAdapter,
  type PromptAnswerErrorCode,
  PromptRegistry,
} from "../../services/prompts/promptRegistry";
import {
  permissionPromptDraft,
  questionPromptDraft,
} from "../../services/prompts/ptyPromptAdapter";
import { capabilitiesFor } from "../../services/providers/capabilities";
import {
  type AnswerValue,
  CHAT_ROW,
  keysForMove,
} from "../../services/questions/answersToKeystrokes";
import { CODEX_ACTIVE_WRITER_CODE } from "../../services/questions/codexScreen";
import { codexAsyncAnswerText } from "../../services/questions/detectCodexUserInput";
import {
  detectGateScreen,
  gateBlockStillPainted,
  permissionContentKey,
  permissionGateKey,
  scrapePermissionGate,
} from "../../services/questions/detectPermissionGate";
import {
  isChatRowOnScreen,
  isLossyViewOf,
  isQuestionMenuOnScreen,
  questionContentKey,
  questionCursorRow,
} from "../../services/questions/detectQuestionFromScreen";
import { detectShellPrompt } from "../../services/questions/detectShellPrompt";
import { detectStartupChoiceGate } from "../../services/questions/detectStartupChoiceGate";
import { type DriveResult, driveQuestionForm } from "../../services/questions/driveQuestionForm";
import { parseStatusLine } from "../../services/questions/parseStatusLine";
import { permissionAnswerKeys } from "../../services/questions/permissionAnswerKeys";
import { type AnswerResolution, resolveAnswer } from "../../services/questions/resolveAnswer";
import type { ClientMessageIds } from "../../services/sessions/clientMessageIds";
import { readClientMessageId } from "../../services/sessions/clientMessageIds";
import { type CodexOwnerSource, findRolloutOwner } from "../../services/sessions/codexRolloutOwner";
import {
  type BusySignal,
  conversationBusy,
  resolveResumeBusyWindowMs,
} from "../../services/sessions/conversationBusy";
import type { IdempotencyStore } from "../../services/sessions/idempotency";
import { readIdempotencyKey } from "../../services/sessions/idempotency";
import { readClaudeSessionRegistry } from "../../services/sessions/processSessionIds";
import {
  listSessionDir,
  OutsideBrowseRootError,
  parseLimit,
  resolveSessionDir,
  searchSessionFiles,
} from "../../session-files";
import type { SessionRegistryBoot } from "../../session-registry-boot";
import type { SessionStore } from "../../session-store";
import type { SessionWatchers } from "../../session-watchers";
import type {
  AskQuestion,
  DiscoveredProcess,
  ExternalTurn,
  ManagedSession,
  PermissionOption,
  ServerWarmupState,
  SessionResponse,
  WSMessage,
} from "../../types";
import { saveUploadFile } from "../../uploads";
import { canonicalizeProjectPath } from "../../utils/canonicalizeProjectPath";
import type { WSHub } from "../../ws-hub";
import { MAX_OUTPUT_LINES } from "../output-lines";

const MAX_FILE_SEARCH_QUERY = 200;
// A mention picker is typing-paced: better a truncated answer in time than a complete one late.
const FILE_SEARCH_BUDGET_MS = 1500;

import {
  BodyTooLargeError,
  classifyResumability,
  conversationToResumableSession,
  json,
  parseSessionListQuery,
  readBody,
  warmingTag,
} from "./http-helpers";

const BROWSE_SYSTEM_PROMPT = (browseRoot: string) =>
  `You are working within the project boundary: ${browseRoot}. ` +
  `Do not read, write, or execute commands that access files or directories outside this boundary.`;

// Upper bound on the process-discovery half of the resume collision probe.
// Enumerating processes costs one CIM/wmic query per pid on Windows, so a
// machine with several CLIs open can take seconds — unacceptable on a path the
// user is waiting on. Past this we fall back to the jsonl_mtime signal alone.
export const RESUME_DISCOVERY_TIMEOUT_MS = 750;

// How long adopt waits for the external process to actually exit after SIGTERM
// before giving up. Exceeding this means the takeover would spawn a second agent
// alongside a live one, so adopt aborts instead.
// How long a discovered-process list stays usable. Shared by the sessions list
// and the resume collision probe so a resume can reuse a warm enumeration.
const DISCOVERY_TTL_MS = 15_000;

export const ADOPT_KILL_TIMEOUT_MS = 5_000;
/** Wait before the single respawn retry after a kill. */
export const ADOPT_RESPAWN_RETRY_MS = 1_000;
const ADOPT_KILL_POLL_MS = 100;

// Hand off to Terminal: SIGINT grace, then the wait after SIGKILL, then how
// long the new tmux pane must survive. Mutable only so tests can shorten them.
export const HANDOFF_TIMING = { graceMs: 5_000, killMs: 2_000, settleMs: 1_000 };

// Session start blocks for the PTY to reach waiting_input/idle before
// responding; past this we fall back to the async 202 shape. Must stay BELOW
// the mobile client's start-request fetch timeout (15s) — at the old 15s value
// the client aborted first ("fetch canceled") and its retry double-spawned
// sessions. Ready normally lands well under this: Claude's quiet-checker and
// Codex's CODEX_READY_FALLBACK_MS (8s) both settle pendingReady first.
const START_READY_TIMEOUT_MS = 10_000;

// Free text for the AskUserQuestion "Type something." row is sequenced on the
// rendered screen: move the cursor, wait until it is on the row, write the text,
// wait for it to paint, then press Enter alone. Each wait is bounded by this, and
// polls the screen rather than sleeping a fixed time.
const TEXT_FIELD_TIMEOUT_MS = 3_000;
const TEXT_FIELD_POLL_MS = 25;

// One wait per key of a multi-question form. The slowest repaint measured on
// Claude Code 2.1.332 was 88 ms. FORM_ROWS is the height a scrolled form gets.
const FORM_TIMING = { timeoutMs: 3_000, pollMs: 25 };
const FORM_ROWS = 100;

/**
 * Scope under which `/start` idempotency keys are remembered. The store is
 * keyed per session, but a start has no session yet — one shared scope is
 * enough because the key is a client-minted UUID, unique per tap.
 */
const START_IDEMPOTENCY_SCOPE = "session-start";

/**
 * What makes two sweeps' readings the same turn state. The evidence time counts,
 * so a turn that ended and another that started between sweeps is a change; a
 * reading dated by the sweep itself (a screen, an `unknown`) moves every time
 * and is not.
 */
function turnKey(turn: ExternalTurn | null): string {
  if (!turn) return "none";
  return `${turn.state}:${turn.updatedAt === turn.observedAt ? "" : turn.updatedAt}`;
}

const RawKeySchema = z.object({
  action: z.enum(["escape", "up", "down", "left", "right", "tab", "shift_tab", "enter"]),
  promptId: z.string().trim().min(1).max(200).optional(),
  confirm: z.literal(true).optional(),
});

const RAW_KEY_BYTES = {
  escape: "\x1b",
  up: "\x1b[A",
  down: "\x1b[B",
  left: "\x1b[D",
  right: "\x1b[C",
  tab: "\t",
  shift_tab: "\x1b[Z",
  enter: "\r",
} as const;

// How long a Codex resume/fork waits for an authoritative startup outcome
// before falling back to the pre-existing "spawned, still booting" behaviour.
//
// Deliberately shorter than START_READY_TIMEOUT_MS: this window only has to
// cover Codex FAILING, and the writer-lock refusal happens when it opens the
// rollout — before the TUI boots at all — not after the 8s ready fallback. A
// resume that is merely slow to paint still answers 201 and finishes booting in
// the background, exactly as it did before.
const CODEX_STARTUP_TIMEOUT_MS = 4_000;

function resolveCodexStartupTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.THREADBASE_CODEX_STARTUP_TIMEOUT_MS;
  if (raw === undefined) return CODEX_STARTUP_TIMEOUT_MS;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : CODEX_STARTUP_TIMEOUT_MS;
}

// Poll until `pid` is gone (signal 0 throws ESRCH) or the timeout elapses.
// Returns true when the process is confirmed gone. Used by adopt so a takeover
// never spawns a second agent while the one it replaces is still alive.
export async function waitForProcessExit(
  pid: number,
  timeoutMs: number,
  pollMs: number = ADOPT_KILL_POLL_MS,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch {
      return true; // ESRCH (or no longer visible to us) — it is gone.
    }
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

// A self-requested takeover (`POST /api/sessions/:id/adopt-after-turn`) waits
// for the requesting turn to end before it kills anything. The hold mirrors
// TURN_DONE_SETTLE_MS, so the final assistant line reaches the JSONL before
// `--resume` reads it; the ceiling keeps a forgotten request from killing the
// session hours later.
const HANDOFF_POLL_MS = 500;
const HANDOFF_HOLD_MS = 2_000;
const HANDOFF_CEILING_MS = 10 * 60_000;

type TurnEndOutcome = "idle" | "turn_ceiling" | "owner_gone" | "aborted";

/**
 * Wait until a Claude registry entry reports the turn over: `status` reads
 * `idle`, written after `since`, and stays that way for `holdMs`. Only an
 * explicit `idle` counts — while a question card is open Claude writes
 * `waiting`, which keeps waiting, as does a missing status.
 *
 * `acceptIdle` also takes an `idle` written before `since`, for a request made
 * from outside the turn. One made from inside it would be reading a stale entry.
 */
export async function waitForTurnEnd(opts: {
  since: number;
  acceptIdle?: boolean;
  read: () => Promise<{ status?: string; statusUpdatedAt?: number } | null>;
  isAlive: () => boolean;
  signal: AbortSignal;
  pollMs?: number;
  holdMs?: number;
  ceilingMs?: number;
}): Promise<TurnEndOutcome> {
  const {
    since,
    acceptIdle = false,
    read,
    isAlive,
    signal,
    pollMs = HANDOFF_POLL_MS,
    holdMs = HANDOFF_HOLD_MS,
    ceilingMs = HANDOFF_CEILING_MS,
  } = opts;
  let idleSince: number | null = null;
  for (;;) {
    if (signal.aborted) return "aborted";
    if (!isAlive()) return "owner_gone";
    const entry = await read().catch(() => null);
    const now = Date.now();
    if (entry?.status === "idle" && (acceptIdle || (entry.statusUpdatedAt ?? 0) > since)) {
      idleSince ??= now;
      if (now - idleSince >= holdMs) return "idle";
    } else {
      idleSince = null;
    }
    if (now - since >= ceilingMs) return "turn_ceiling";
    // Rejects at once on an abort, even one that fired during the read; the loop top returns it.
    await sleep(pollMs, undefined, { signal }).catch(() => {});
  }
}

/** Which caller is acting on an external session's owner. */
type ExternalAction = "adopt" | "terminate";

/** The process outside this streamer that owns a conversation. */
interface ExternalOwner {
  pid: number;
  /** The id a respawned session is keyed by. */
  spawnId: string;
  provider?: ProviderName;
  /** Resolved (and checked to exist) only for adopt; may be empty for terminate. */
  projectPath: string;
  projectName?: string;
  branch?: string;
  /** Provider-side id for the resume, when it differs from `spawnId`. */
  resumeId?: string;
}

type OwnerResolution =
  | { ok: true; owner: ExternalOwner }
  | { ok: false; status: number; body: Record<string, unknown> };

function refuse(status: number, body: Record<string, unknown>): OwnerResolution {
  return { ok: false, status, body };
}

/**
 * The 409 body for a Codex conversation another client already owns.
 *
 * Keeps `code: "CONVERSATION_BUSY"` on purpose: released mobile builds switch
 * on that string, and a new top-level code would land as a generic network
 * error with no recovery UI. The Codex-specific truth is carried additively —
 * `reasonCode` names the real cause, and the capability flags say what the
 * client may offer, so nothing has to be inferred from `likelyOwner`.
 *
 * `canForce` is false because `force` only ever bypassed OUR heuristic; Codex's
 * writer lock is enforced inside Codex.
 *
 * `canTakeOver` is offered only when the owner is a standalone `codex` TUI:
 * that process owns exactly one conversation, so killing it costs the user
 * only the turn in flight. It stays false for every other owner — a shared VS
 * Code / desktop app-server hosts unrelated threads, and for an unidentified
 * owner there is nothing to prove it does not.
 */
function codexSessionActiveBody(outcome: {
  detectedBy: BusySignal[];
  lastActivityMs: number | null;
  ownerPid?: number;
  ownerSource?: CodexOwnerSource;
}): Record<string, unknown> {
  return {
    error: "This Codex session is already open in another client",
    code: "CONVERSATION_BUSY",
    reasonCode: "CODEX_SESSION_ACTIVE",
    provider: CODEX_CLI_PROVIDER,
    detectedBy: outcome.detectedBy,
    lastActivityMs: outcome.lastActivityMs,
    likelyOwner: "external",
    canForce: false,
    // Offered only against a standalone `codex` TUI, which owns exactly one
    // conversation. A desktop/VS Code `codex app-server` hosts several
    // unrelated threads in one process, so killing it to reclaim this
    // conversation would take the others with it — see codexRolloutOwner.ts.
    canTakeOver: outcome.ownerSource === "terminal",
    canFork: true,
    ...(outcome.ownerPid != null && { ownerPid: outcome.ownerPid }),
    ...(outcome.ownerSource != null && { ownerSource: outcome.ownerSource }),
  };
}

/**
 * Prompt-answer taxonomy to HTTP status.
 *
 * The validation class is 400, matching what the legacy `/answer` route already
 * returns for the same "this answer cannot be applied to this prompt" family;
 * the state class — the prompt moved on, or never existed here — is 409/404.
 */
// Codex and Copilot cards are synthesized by their runners from their own TUI,
// and retired by them when the dialog leaves the screen. No Claude scraper
// matches either screen, so for these the pending map is the authority on
// whether a gate is still open, never a re-scrape. Muse has no screen at all:
// its cards are requests from `muse serve`, retired when it settles them.
function runnerOwnsGates(provider: string | undefined): boolean {
  return (
    provider === CODEX_CLI_PROVIDER || provider === COPILOT_PROVIDER || provider === MUSE_PROVIDER
  );
}

function promptAnswerStatus(code: PromptAnswerErrorCode): number {
  switch (code) {
    case "prompt_not_found":
      return 404;
    case "provider_error":
      return 502;
    case "unknown_question":
    case "unknown_option":
    case "incomplete_answer":
    case "unsupported_prompt_shape":
    case "note_not_accepted":
      return 400;
    default:
      return 409;
  }
}

/**
 * Everything SessionHandlers reads from the server. Same split as
 * ConversationHandlersDeps: collaborators the server constructor already built
 * are passed by reference (Maps and Sets keep identity, so a mutation here is
 * the same mutation the server and its tests observe), anything bound later or
 * swapped by tests is a thunk, and the handful of methods that stay on
 * StreamerServer are late-bound calls back into it.
 *
 * Nothing here owns state. `pendingQuestions`, `pendingPermission`,
 * `contendedSessions`, `selfPtyEndedAt`, `sessionFileMap`, `sessionSubscribers`
 * and `idempotency` remain StreamerServer instance properties — tests reach
 * into them through `(server as any)`, and the WS/PTY callbacks that also read
 * them never moved.
 */
export type SessionHandlersDeps = {
  sessionStore: SessionStore;
  /** Where each discovery sweep records Claude Code peer names; null without runtime.db. */
  peerNames?: () => SessionPeerNamesRepository | null;
  ptyManager: LiveSessionManager;
  /** Bound on each wait of the free-text answer sequence; tests shorten it. */
  textFieldTimeoutMs?: number;
  /** Waits of the multi-question form drive; tests shorten them. */
  multiAnswerTiming?: { timeoutMs: number; pollMs: number };
  sessionGeometry: Map<string, { cols: number; rows: number }>;
  wsHub: WSHub;
  scannerManager: ScannerManager;
  sessionWatchers: SessionWatchers;
  registryBoot: SessionRegistryBoot;
  externalTailManager: ExternalTailManager;
  idempotency: IdempotencyStore;
  /** Optional so test harnesses that predate it keep constructing. */
  clientMessageIds?: ClientMessageIds;
  sessionStatusBus: EventEmitter;
  sessionFileMap: Map<string, string>;
  promptRegistry: PromptRegistry;
  pendingQuestions: Map<string, PendingQuestion>;
  pendingQuestionKey: Map<string, string>;
  pendingPermission: Map<string, PendingPermission>;
  pendingPermissionKey: Map<string, string>;
  contendedSessions: Set<string>;
  selfPtyEndedAt: Map<string, number>;
  sessionSubscribers: Map<string, Set<WebSocket>>;
  agentConfig: AgentConfig;
  agentClient: AgentClient | null;
  conversationWriter: ConversationWriter | null;
  flowCatalogue: FlowCatalogue | null;
  /** Late-bound like `cache`: runtime.db opens during listen(). */
  agentRuns: () => AgentRunsRepository | null;
  defaultSystemPrompt: string;
  codexSystemPromptEnabled: boolean;
  cacheDir: string;

  // Late-bound: opened during listen(), rebound by the integrity monitor's
  // reset-and-rescan, mutated by PUT /api/config/claude-flags, resolved
  // asynchronously at boot (browseRoot), or swapped on the instance by tests.
  cache: () => ConversationCache | null;
  includeSubagentSessions?: () => boolean;
  log: () => Logger;
  browseRoot: () => string | null;
  browseUnrestricted: () => boolean;
  claudeFlags: () => ClaudeFlagValues;
  claudeExtraArgs: () => string | undefined;
  dbPool: () => Awaited<ReturnType<typeof createPool>> | null;
  dbInstanceId: () => string | null;

  // The discovered-process cache and its single-flight. Read and written from
  // here, but owned by StreamerServer — close() and the session list read them.
  discoveryCache: () => { entries: DiscoveredProcess[]; fetchedAt: number } | null;
  setDiscoveryCache: (value: { entries: DiscoveredProcess[]; fetchedAt: number } | null) => void;
  discoveryInFlight: () => Promise<DiscoveredProcess[]> | null;
  setDiscoveryInFlight: (value: Promise<DiscoveredProcess[]> | null) => void;

  // Methods that stay on StreamerServer.
  /** `serveCached`: the read may answer during the startup scan (see StreamerServer). */
  rejectIfWarmingUp: (res: ServerResponse, serveCached?: "conversations" | "sessions") => boolean;
  /** The warm-up in progress, read after the gate let a request through (so: partial). */
  warmupState?: () => ServerWarmupState | null;
  ptyAttachedIds: () => Set<string>;
  withReconciledLifecycle: (sessions: readonly SessionResponse[]) => readonly SessionResponse[];
  broadcastOrUnicastSessionList: (req: IncomingMessage) => void;
  checkSessionStartRateLimit: (ip: string) => boolean;
  checkSessionInputRateLimit: (sessionId: string) => boolean;
  spawnFlagOverrides: () => {
    permissionMode: PermissionMode;
    model: string;
    effort: EffortLevel;
  };
  resolveResumeId: (sessionId: string) => string | null;
  resolveConversationTarget: (sessionId: string) => Promise<
    | ResumeFailure
    | {
        ok: true;
        historyId: string;
        jsonlPath: string | null;
        historyPath: string | null;
        conv: any;
        projectPath: string;
        provider: ProviderName;
      }
  >;
  waitForStartupOutcome: (
    sessionId: string,
    timeoutMs: number,
  ) => Promise<{ outcome: "ready" | "failed" | "timeout"; session: ManagedSession | null }>;
  forgetSession: (sessionId: string) => void;
  abandonFailedStart: (sessionId: string) => void;
  armHoldWhenIdle: (
    sessionId: string,
    opts?: { ignoreWatchers?: boolean; deleteAfter?: boolean },
  ) => "held" | "armed" | "no_session";
  enrichResumedSessionAsync: (sessionId: string, projectPath: string, conv: any) => void;
  findJsonlPath: (uuid: string) => string | null;
  readCwdFromJsonl: (filePath: string) => Promise<string | null>;
};

/**
 * The session lifecycle surface: list/get, start, resume, fork, adopt, input,
 * answers, permission gates, uploads, stop/cancel and session names.
 *
 * Extracted from StreamerServer so session work stops editing the server file
 * (see docs/plans/2026-07-12-server-ts-split.md, PR 8). State stays on the
 * server: this class only reads and mutates it through `deps`.
 */
export class SessionHandlers {
  constructor(private deps: SessionHandlersDeps) {}

  /** Self-requested takeovers waiting for their turn to end, by session id. */
  private deferredAdopts = new Map<string, AbortController>();

  private get sessionStore(): SessionStore {
    return this.deps.sessionStore;
  }

  private get ptyManager(): LiveSessionManager {
    return this.deps.ptyManager;
  }

  private get wsHub(): WSHub {
    return this.deps.wsHub;
  }

  private get scannerManager(): ScannerManager {
    return this.deps.scannerManager;
  }

  private get sessionWatchers(): SessionWatchers {
    return this.deps.sessionWatchers;
  }

  private get registryBoot(): SessionRegistryBoot {
    return this.deps.registryBoot;
  }

  private get externalTailManager(): ExternalTailManager {
    return this.deps.externalTailManager;
  }

  private get idempotency(): IdempotencyStore {
    return this.deps.idempotency;
  }

  private get sessionStatusBus(): EventEmitter {
    return this.deps.sessionStatusBus;
  }

  private get sessionFileMap(): Map<string, string> {
    return this.deps.sessionFileMap;
  }

  private get pendingQuestions(): SessionHandlersDeps["pendingQuestions"] {
    return this.deps.pendingQuestions;
  }

  private get promptRegistry(): PromptRegistry {
    if (!this.deps.promptRegistry) this.deps.promptRegistry = new PromptRegistry();
    return this.deps.promptRegistry;
  }

  private get pendingQuestionKey(): Map<string, string> {
    return this.deps.pendingQuestionKey;
  }

  private get pendingPermission(): SessionHandlersDeps["pendingPermission"] {
    return this.deps.pendingPermission;
  }

  private get pendingPermissionKey(): Map<string, string> {
    return this.deps.pendingPermissionKey;
  }

  private get contendedSessions(): Set<string> {
    return this.deps.contendedSessions;
  }

  private get selfPtyEndedAt(): Map<string, number> {
    return this.deps.selfPtyEndedAt;
  }

  private get sessionSubscribers(): Map<string, Set<WebSocket>> {
    return this.deps.sessionSubscribers;
  }

  // Prompt lifecycle events (question / permission and their cancellations)
  // carry prompt content and go ONLY to the session's subscribers — never to
  // every connected socket. A client that subscribes after a prompt opened
  // gets it from the subscribe replay (server-wiring), not from a broadcast.
  // Questions answered through this server. pendingQuestionKey alone cannot
  // recognise one coming back: it needs identical option labels, which a screen
  // card (with the TUI's two extra rows) and its transcript copy never share.
  private answeredQuestions = new Map<string, { questions: AskQuestion[]; answeredAt: number }[]>();

  private rememberAnswered(sessionId: string, questions: AskQuestion[]): void {
    const list = this.answeredQuestions.get(sessionId) ?? [];
    list.push({ questions, answeredAt: Date.now() });
    this.answeredQuestions.set(sessionId, list);
  }

  /** The PTY is gone: resume tails from the end of the transcript, so no old copy comes back. */
  forgetAnswered(sessionId: string): void {
    this.answeredQuestions.delete(sessionId);
  }

  /**
   * True for the transcript copy of an answered question. Claude can flush it
   * after the answer, but the line is stamped when the question was asked, so
   * one stamped after the answer is a new question with the same wording.
   */
  isAnsweredTranscript(
    sessionId: string,
    toolUseId: string,
    questions: AskQuestion[],
    lines: string[],
  ): boolean {
    const answered = this.answeredQuestions.get(sessionId);
    if (!answered) return false;
    const line = lines.find((l) => l.includes(toolUseId) && l.includes('"tool_use"'));
    const askedAt = Date.parse(line ? (JSON.parse(line).timestamp ?? "") : "");
    return answered.some((a) => askedAt <= a.answeredAt && isLossyViewOf(a.questions, questions));
  }

  private broadcastToSession(sessionId: string, message: WSMessage): void {
    this.wsHub.broadcastToClients(this.sessionSubscribers.get(sessionId) ?? [], message);
  }

  private get agentConfig(): AgentConfig {
    return this.deps.agentConfig;
  }

  private get agentClient(): AgentClient | null {
    return this.deps.agentClient;
  }

  private get defaultSystemPrompt(): string {
    return this.deps.defaultSystemPrompt;
  }

  private get codexSystemPromptEnabled(): boolean {
    return this.deps.codexSystemPromptEnabled;
  }

  private get cacheDir(): string {
    return this.deps.cacheDir;
  }

  private get cache(): ConversationCache | null {
    return this.deps.cache();
  }

  private get log(): Logger {
    return this.deps.log();
  }

  private get browseRoot(): string | null {
    return this.deps.browseRoot();
  }

  private get claudeFlags(): ClaudeFlagValues {
    return this.deps.claudeFlags();
  }

  private get claudeExtraArgs(): string | undefined {
    return this.deps.claudeExtraArgs();
  }

  private get dbPool(): Awaited<ReturnType<typeof createPool>> | null {
    return this.deps.dbPool();
  }

  private get dbInstanceId(): string | null {
    return this.deps.dbInstanceId();
  }

  private get discoveryCache(): { entries: DiscoveredProcess[]; fetchedAt: number } | null {
    return this.deps.discoveryCache();
  }

  private set discoveryCache(value: { entries: DiscoveredProcess[]; fetchedAt: number } | null) {
    this.deps.setDiscoveryCache(value);
  }

  private get discoveryInFlight(): Promise<DiscoveredProcess[]> | null {
    return this.deps.discoveryInFlight();
  }

  private set discoveryInFlight(value: Promise<DiscoveredProcess[]> | null) {
    this.deps.setDiscoveryInFlight(value);
  }

  async handleListSessions(url: URL, res: ServerResponse): Promise<void> {
    if (this.deps.rejectIfWarmingUp(res, "sessions")) return;
    const warming = this.deps.warmupState?.() ?? null;

    await this.refreshDiscovery();

    // "Resume" on a folder: its multi-agent sessions whose latest run did not
    // finish (stopped, failed, or still running or waiting). A plain array.
    const unfinishedIn = url.searchParams.get("unfinishedIn");
    if (unfinishedIn !== null) {
      const folder = canonicalizeProjectPath(unfinishedIn);
      const ids = new Set(
        (this.deps.agentRuns()?.listOpen() ?? [])
          .filter(
            (r) =>
              r.latestEnding !== "finished" && canonicalizeProjectPath(r.projectPath) === folder,
          )
          .map((r) => r.sessionId),
      );
      json(
        res,
        200,
        this.withPendingPrompts(
          this.deps.withReconciledLifecycle(
            this.sessionStore.list(this.deps.ptyAttachedIds()).filter((s) => ids.has(s.id)),
          ),
        ),
      );
      return;
    }

    // Backwards compat: a bare GET /api/sessions returns the legacy plain
    // array. Any pagination param switches to the new envelope.
    const hasPaginationParams =
      url.searchParams.has("limit") ||
      url.searchParams.has("cursor") ||
      url.searchParams.has("sortBy") ||
      url.searchParams.has("order") ||
      url.searchParams.has("status");

    if (!hasPaginationParams) {
      json(
        res,
        200,
        this.withPendingPrompts(
          this.externalTailManager.withExternalActivity(
            this.deps.withReconciledLifecycle(this.sessionStore.list(this.deps.ptyAttachedIds())),
          ),
        ),
      );
      return;
    }

    const parsed = parseSessionListQuery(url);
    if ("error" in parsed) {
      json(res, 400, { error: parsed.error });
      return;
    }

    try {
      const page = this.sessionStore.paginate(this.deps.ptyAttachedIds(), parsed.query);
      page.sessions = this.withPendingPrompts(
        this.externalTailManager.withExternalActivity(
          this.deps.withReconciledLifecycle(page.sessions),
        ),
      );
      json(res, 200, { ...page, ...warmingTag(warming) });
    } catch (err) {
      if (err instanceof Error && err.message === "INVALID_CURSOR") {
        json(res, 400, { error: "Invalid cursor" });
        return;
      }
      throw err;
    }
  }

  // Added here rather than in SessionStore, which also feeds session_update:
  // only the list needs the prompt text. hasOpenPrompt flipping is the refetch cue.
  private withPendingPrompts(sessions: readonly SessionResponse[]): SessionResponse[] {
    return sessions.map((session) => {
      const pendingPrompts = this.promptRegistry.openPrompts(session.id);
      return pendingPrompts.length > 0 ? { ...session, pendingPrompts } : session;
    });
  }

  /**
   * Agent processes on the machine minus this streamer's own PTY children.
   * Ownership is by pid, not conversation id: a child can report an id other than
   * the one it was spawned under (its registry follows the process, e.g. after
   * `EnterWorktree`), and id matching alone then lists our own session a second
   * time under an id no conversation has — it opens as "conversation not found".
   */
  private async discoverExternalProcesses(): Promise<DiscoveredProcess[]> {
    const discovered = await discoverClaudeProcesses();
    // Before the owned-pid filter: our own PTY children carry a peer name too.
    this.sessionStore.recordPeers(discovered);
    try {
      this.deps.peerNames?.()?.record(discovered);
    } catch (err) {
      this.log.warn(
        `[discovery] peer name write failed: ${err instanceof Error ? err.message : String(err)}`,
        {
          event: "session.peer_name_write_failed",
        },
      );
    }
    const ownedPids = new Set<number>();
    for (const s of this.ptyManager.listSessions()) {
      const pid = this.ptyManager.getPid(s.id);
      if (pid != null) ownedPids.add(pid);
    }
    return discovered.filter((d) => !ownedPids.has(d.pid));
  }

  private livenessBaselined = false;
  private lastScan = 0;
  private appliedScan = 0;
  /** Pids terminate dropped, each with the last scan that had started by then. */
  private readonly droppedPids = new Map<number, number>();

  /**
   * Store what a scan found, and return it, or null when a later-started scan
   * was applied first. `scan` is the `++lastScan` taken when the reading began.
   * A process dropped since then is left out: the scan may have seen it alive.
   */
  private applyScan(scan: number, found: DiscoveredProcess[]): DiscoveredProcess[] | null {
    if (scan < this.appliedScan) return null;
    this.appliedScan = scan;
    const current = found.filter((d) => scan > (this.droppedPids.get(d.pid) ?? 0));
    this.changeDiscovered(() => this.sessionStore.setDiscovered(current));
    return current;
  }

  /**
   * Change the discovered processes and push what that changed, since nothing
   * else tells a client that an external process started, exited or moved to
   * another turn state. Every change must come through here: one made directly
   * on the store would be swallowed. The first sweep has nothing to compare
   * against, so it announces nothing.
   */
  private changeDiscovered(change: () => void): void {
    const before = this.sessionStore.externalTurns();
    change();
    const after = this.sessionStore.externalTurns();
    if (this.livenessBaselined) {
      for (const [conversationId, externalTurn] of after) {
        const previous = before.get(conversationId);
        if (previous === undefined) {
          this.broadcastLiveness(conversationId, "alive");
        } else if (turnKey(previous) !== turnKey(externalTurn)) {
          this.wsHub.broadcast({ type: "external_turn_changed", conversationId, externalTurn });
        }
      }
      for (const id of before.keys()) if (!after.has(id)) this.broadcastLiveness(id, "gone");
    }
    this.livenessBaselined = true;
  }

  private broadcastLiveness(conversationId: string, processLiveness: "alive" | "gone"): void {
    let meta: ReturnType<ConversationCache["getMetaById"]> | undefined;
    try {
      meta = this.deps.cache()?.getMetaById(conversationId);
    } catch (err) {
      // The frame works without it, and terminate has already killed the process.
      this.log.warn(
        `[discovery] cache read failed: ${err instanceof Error ? err.message : String(err)}`,
        { event: "session.liveness_meta_failed", conversationId },
      );
    }
    this.wsHub.broadcast({
      type: "conversation_updated",
      conversationId,
      messageCount: meta?.messageCount ?? 0,
      lastActivity: meta?.lastActivity ?? new Date().toISOString(),
      ownership: "external",
      processLiveness,
    });
  }

  /**
   * Refresh the discovered-process list, sharing one in-flight enumeration
   * across concurrent callers and honouring the 15s TTL cache.
   */
  async refreshDiscovery(): Promise<DiscoveredProcess[]> {
    const cached = this.discoveryCache;
    if (cached && Date.now() - cached.fetchedAt < DISCOVERY_TTL_MS) {
      return cached.entries;
    }
    if (this.discoveryInFlight) {
      return this.discoveryInFlight;
    }

    let flight!: Promise<DiscoveredProcess[]>;
    flight = (async (): Promise<DiscoveredProcess[]> => {
      try {
        const scan = ++this.lastScan;
        const discovered = this.applyScan(scan, await this.discoverExternalProcesses());
        if (!discovered) return this.sessionStore.externalProcesses();
        this.discoveryCache = { entries: discovered, fetchedAt: Date.now() };
        return discovered;
      } catch (err) {
        // Discovery is best-effort — keep any previous cache rather than
        // remembering a failure as "nothing is running". Logged, because the
        // fallback is empty after a restart and looks exactly like "nothing is".
        this.log.warn(
          `[discovery] discovery failed: ${err instanceof Error ? err.message : String(err)}`,
          { event: "session.discovery_failed" },
        );
        return this.discoveryCache?.entries ?? [];
      } finally {
        if (this.discoveryInFlight === flight) {
          this.discoveryInFlight = null;
        }
      }
    })();

    this.discoveryInFlight = flight;
    return flight;
  }

  async handleGetSession(sessionId: string, res: ServerResponse): Promise<void> {
    if (this.deps.rejectIfWarmingUp(res, "sessions")) return;
    // A response copy, so decorating it means building a new object — see
    // SessionStore.get(). Persisting anything here would need updateManaged().
    const base = this.sessionStore.get(sessionId, this.deps.ptyAttachedIds());
    if (base) {
      // Apply a boot-reconciliation verdict if one exists for this session and
      // it isn't live here — the detail screen is where the distinction between
      // `detached` and `orphaned` actually matters to a user.
      const reconciled = this.deps.withReconciledLifecycle([base])[0];
      const session: SessionResponse = {
        ...base,
        ...(!base.projectPath || existsSync(base.projectPath)
          ? {}
          : { failureReason: `Project directory not found: ${base.projectPath}` }),
        lifecycle: reconciled.lifecycle,
        lifecycleSource: reconciled.lifecycleSource,
      };
      // Scrape model/effort/permission-mode off the live PTY's rendered status
      // line so the client can show them natively instead of parsing terminal
      // text. Live sessions only, and strictly best-effort: a failed scrape
      // leaves the fields absent rather than failing the request.
      if (this.ptyManager.hasSession(sessionId)) {
        try {
          const lines = await this.ptyManager.getOutputLines(sessionId, 10);
          const status = parseStatusLine(lines);
          // The scrape is what the TUI shows now, so it outranks the model
          // recorded at spawn (a /model switch changes it).
          if (status.model) session.model = status.model;
          if (status.effort) session.effort = status.effort;
          if (status.permissionMode) session.permissionMode = status.permissionMode;
        } catch {
          // PTY raced away between hasSession() and the read — report what we have.
        }
      }
      json(res, 200, session);
      return;
    }
    // Fall back to the conversation cache: older mobile builds tap recents
    // entries via GET /api/sessions/:id even though those IDs are conversation
    // UUIDs, not live sessions. Returning a resumable shape (status=on_hold)
    // lets the mobile open flow proceed to /api/sessions/resume.
    const conversation = this.cache?.getMetaById(sessionId);
    if (conversation && !conversation.deletedAt) {
      json(res, 200, conversationToResumableSession(conversation));
      return;
    }
    // A partial index cannot say "not found": the conversation may be on disk
    // and not scanned yet. Ask the client to retry, as before the warm-up served.
    if (this.deps.warmupState?.() && this.deps.rejectIfWarmingUp(res)) return;
    json(res, 404, { error: "Session not found" });
  }

  async handleResume(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req);
    // Accept both sessionId (new) and conversationId (legacy alias)
    const sessionId: string | undefined = body.sessionId ?? body.conversationId;

    if (!sessionId) {
      json(res, 400, { error: "Missing sessionId" });
      return;
    }

    const outcome = await this.resumeSession({
      sessionId,
      force: body.force === true,
      projectName: body.projectName,
      branch: body.branch,
      additionalPaths: body.additionalPaths,
    });

    if (!outcome.ok) {
      switch (outcome.reason) {
        case "history_file_missing":
          // The cache can keep a "tailed ghost" row (JSONL deleted out-of-band,
          // e.g. bulk branch/worktree cleanup) so its history stays viewable via
          // GET /:id — see pruneGhostFiles(). It can never be resumed though, so
          // give a distinct, non-retryable reason instead of a generic 404 that
          // sends mobile into a retry loop.
          json(res, 404, {
            error: "Conversation history file is missing; it can no longer be resumed",
            code: "history_file_missing",
          });
          return;
        case "no_project_path":
          json(res, 400, { error: "Could not determine project path" });
          return;
        case "conversation_busy":
          json(res, 409, {
            error: "This conversation looks active in another session",
            code: "CONVERSATION_BUSY",
            detectedBy: outcome.detectedBy,
            lastActivityMs: outcome.lastActivityMs,
            likelyOwner: outcome.likelyOwner,
            // Additive capability hints (see docs/compatibility/tb-mobile.md).
            // Older clients ignore them and keep deriving the same actions from
            // `likelyOwner`; newer ones must honour these instead of guessing.
            canForce: true,
            canTakeOver: outcome.likelyOwner === "external",
            canFork: false,
          });
          return;
        case "codex_session_active":
          json(res, 409, codexSessionActiveBody(outcome));
          return;
        case "muse_session_active":
          json(res, 409, {
            error: "This Muse session is already open in another client",
            code: "CONVERSATION_BUSY",
            reasonCode: "MUSE_SESSION_ACTIVE",
            provider: MUSE_PROVIDER,
            detectedBy: outcome.detectedBy,
            lastActivityMs: outcome.lastActivityMs,
            likelyOwner: "external",
            canForce: false,
            canTakeOver: false,
            canFork: false,
          });
          return;
        case "codex_start_failed":
          json(res, 502, {
            error: outcome.failureReason,
            code: "SESSION_START_FAILED",
            provider: CODEX_CLI_PROVIDER,
          });
          return;
        case "invalid_additional_paths":
          json(res, 400, { error: outcome.error, code: outcome.code });
          return;
      }
    }

    // Already ours: answer 200 rather than 201, and broadcast nothing — the
    // session list did not change.
    if (outcome.alreadyRunning) {
      json(res, 200, outcome.response);
      return;
    }

    this.deps.broadcastOrUnicastSessionList(req);
    json(res, 201, outcome.response ?? outcome.session);
  }

  /**
   * `POST /api/sessions/:id/fork` — continue a conversation this streamer is
   * not allowed to resume, without touching whoever owns it.
   *
   * Codex only (`codex fork <id>`): Claude Code has no equivalent, and there is
   * no safe generic fallback — quietly resuming instead would attach to the
   * exact writer the caller is trying to leave alone, which is the failure this
   * endpoint exists to avoid.
   *
   * NOT idempotent by default: every accepted call starts another Codex
   * process and another rollout. Clients that retry on timeout must send
   * `idempotencyKey`, which replays the first outcome for 10 minutes (same
   * store and semantics as `POST /:id/input`).
   */
  async handleFork(sessionId: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req);

    let idempotencyKey: string | undefined;
    try {
      idempotencyKey = readIdempotencyKey(body as Record<string, unknown>);
    } catch (err) {
      json(res, 400, { error: err instanceof Error ? err.message : "Invalid idempotencyKey" });
      return;
    }
    if (idempotencyKey) {
      const replayed = this.idempotency.get(sessionId, idempotencyKey);
      if (replayed) {
        json(res, replayed.status, replayed.body);
        return;
      }
    }

    const target = await this.deps.resolveConversationTarget(sessionId);
    if (!target.ok) {
      if (target.reason === "history_file_missing") {
        json(res, 404, {
          error: "Conversation history file is missing; it can no longer be forked",
          code: "history_file_missing",
        });
      } else {
        json(res, 400, { error: "Could not determine project path" });
      }
      return;
    }
    if (target.provider !== CODEX_CLI_PROVIDER && target.provider !== GROK_BUILD_PROVIDER) {
      json(res, 501, {
        error: "Forking is only supported for Codex and Grok Build sessions",
        code: "UNSUPPORTED_PROVIDER",
        provider: target.provider,
      });
      return;
    }

    // A fork continues the source's work, so it keeps the source's directories.
    const additionalPaths = await this.recallAdditionalPaths(
      sessionId,
      target.historyId,
      target.provider,
      target.projectPath,
    );

    this.discoveryCache = null;

    let session: ManagedSession;
    try {
      session = await this.ptyManager.startFork({
        provider: target.provider,
        // The rollout id, never the placeholder the client navigated to — it is
        // the only id `codex fork` accepts.
        forkFromId: target.historyId,
        projectPath: target.projectPath,
        ...(additionalPaths.length > 0 && { additionalPaths }),
        projectName: body.projectName,
        branch: body.branch,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to fork session";
      const statusCode =
        typeof (err as Error & { statusCode?: unknown }).statusCode === "number"
          ? (err as Error & { statusCode: number }).statusCode
          : 500;
      this.log.error(`[fork] failed to fork ${sessionId}: ${message}`, {
        event: "session.fork_failed",
        sessionId,
        error: message,
      });
      json(res, statusCode, { error: message, code: "FORK_FAILED" });
      return;
    }

    // The fork's own id is a placeholder until Codex writes its rollout; the
    // source id is recorded separately and deliberately never written into
    // `resumedFromConversationId` — the two histories diverge here.
    session.forkedFromConversationId = target.historyId;
    this.sessionStore.addManaged(session);
    this.registryBoot.recordSessionSpawn(session);

    if (target.provider === GROK_BUILD_PROVIDER) {
      this.sessionWatchers.watchForGrokTranscript(session.id, target.projectPath);
      const current = this.sessionStore.get(session.id, this.deps.ptyAttachedIds()) ?? session;
      if (idempotencyKey) {
        this.idempotency.set(sessionId, idempotencyKey, {
          status: 200,
          body: { session: current },
        });
      }
      this.deps.broadcastOrUnicastSessionList(req);
      json(res, 200, { session: current });
      return;
    }

    const { outcome, session: settled } = await this.deps.waitForStartupOutcome(
      session.id,
      resolveCodexStartupTimeoutMs(),
    );
    if (outcome === "failed") {
      const failed = settled ?? this.sessionStore.getManaged(session.id);
      this.deps.abandonFailedStart(session.id);
      if (failed?.failureCode === CODEX_ACTIVE_WRITER_CODE) {
        // Rare but real: Codex can refuse a fork too (e.g. the source rollout
        // is mid-write). Same structured collision the resume path returns.
        json(res, 409, codexSessionActiveBody({ detectedBy: [], lastActivityMs: null }));
        return;
      }
      json(res, 502, {
        error: failed?.failureReason ?? "Codex exited before the fork became ready",
        code: "SESSION_START_FAILED",
        provider: CODEX_CLI_PROVIDER,
      });
      return;
    }

    // Bind the NEW rollout id. The candidate filter requires a session_meta
    // created at/after this session started, so it can never re-bind the source.
    this.sessionWatchers.watchForCodexRollout(session.id, target.projectPath);

    const response = this.sessionStore.get(session.id, this.deps.ptyAttachedIds());
    const result = {
      status: outcome === "ready" ? 201 : 202,
      body:
        outcome === "ready"
          ? (response ?? session)
          : { id: session.id, status: "pending", forkedFromConversationId: target.historyId },
    };
    if (idempotencyKey) this.idempotency.set(sessionId, idempotencyKey, result);

    this.log.info(`[fork] forked ${target.historyId} into ${session.id}`, {
      event: "session.forked",
      sessionId: session.id,
      forkedFromConversationId: target.historyId,
      outcome,
    });
    this.deps.broadcastOrUnicastSessionList(req);
    json(res, result.status, result.body);
  }

  /**
   * Resume a session, from an HTTP request or from the boot path.
   *
   * Extracted from `handleResume` so both callers hit the **same collision
   * probe** (plan Phase 7c). The probe is what stops this streamer attaching to
   * a conversation an external terminal already owns; a second, hand-adapted
   * copy of this sequence in the boot path is how two agents end up appending
   * to one JSONL at 4am with nobody watching.
   *
   * Returns a typed reason rather than writing a response, so the HTTP caller
   * maps it to a status code and the boot caller logs it.
   */
  async resumeSession(opts: {
    sessionId: string;
    force?: boolean;
    projectName?: string;
    branch?: string;
    /**
     * Raw `additionalPaths` from the request. Absent means "the ones this
     * conversation last ran with"; an explicit list (even empty) replaces them.
     */
    additionalPaths?: unknown;
  }): Promise<ResumeOutcome> {
    const { sessionId } = opts;
    const managed = this.sessionStore.getManaged(sessionId);
    const includeSubagents =
      this.deps.includeSubagentSessions?.() ?? this.cache?.includeSubagentSessions ?? false;
    if (
      (managed?.isSubagent && !includeSubagents) ||
      this.cache?.isExcludedSubagent(managed?.boundConversationId ?? sessionId)
    ) {
      return { ok: false, reason: "history_file_missing" };
    }

    // If a PTY is already running for this session, return it immediately
    if (this.ptyManager.hasSession(sessionId)) {
      const resp = this.sessionStore.get(sessionId, this.deps.ptyAttachedIds());
      if (resp) {
        return { ok: true, alreadyRunning: true, session: null, response: resp };
      }
    }

    const target = await this.deps.resolveConversationTarget(sessionId);
    if (!target.ok) return target;
    const { historyId, jsonlPath, historyPath, conv, projectPath, provider } = target;
    let additionalPaths: string[];
    if (opts.additionalPaths === undefined) {
      additionalPaths = await this.recallAdditionalPaths(
        sessionId,
        historyId,
        provider,
        projectPath,
      );
    } else {
      const resolved = await this.resolveStartAdditionalPaths(
        provider,
        projectPath,
        opts.additionalPaths,
      );
      if (!resolved.ok) {
        return {
          ok: false,
          reason: "invalid_additional_paths",
          error: resolved.error,
          code: resolved.code,
        };
      }
      additionalPaths = resolved.paths;
    }
    let classification:
      | { isSubagent?: boolean | null; parentConversationId?: string | null }
      | null
      | undefined = this.cache?.getMetaById(historyId);
    const classificationPath = historyPath || jsonlPath;
    if (classification?.isSubagent == null && classificationPath) {
      try {
        if (provider === CLAUDE_CODE_PROVIDER || provider === CODEX_CLI_PROVIDER) {
          classification = classifyConversationFile(classificationPath, provider);
        }
      } catch {
        // The existing target/readiness checks own unreadable-history errors.
      }
    }
    if (!includeSubagents && classification?.isSubagent)
      return { ok: false, reason: "history_file_missing" };

    // Codex-only fast path: does another process hold this exact rollout open?
    // The generic probe below cannot answer that — a Codex owner need not carry
    // the rollout id in argv, and an owned rollout can sit quiet well past the
    // mtime window (the 2026-08-09 incident). An open handle is the same
    // condition Codex's own writer lock rejects, so this is treated as
    // authoritative and `force` does NOT bypass it: forcing would spawn a PTY
    // that Codex refuses anyway, and answer 201 for a session that will never
    // become usable. Fork is the recovery path, not force.
    if (provider === CODEX_CLI_PROVIDER && historyPath) {
      const owner = await findRolloutOwner(historyPath);
      if (owner) {
        this.log.info(`[resume] codex rollout held by pid ${owner.pid}`, {
          event: "session.codex_rollout_busy",
          sessionId,
          historyId,
          ownerPid: owner.pid,
          ownerCommand: owner.command,
        });
        return {
          ok: false,
          reason: "codex_session_active",
          detectedBy: ["file_handle"],
          lastActivityMs: null,
          ownerPid: owner.pid,
          ownerSource: owner.source,
        };
      }
    }

    // Pre-flight collision check: refuse to resume a conversation that looks
    // actively owned elsewhere, unless the caller forces it. Runs AFTER the
    // hasSession early-return above (a session this streamer already owns still
    // returns 200). NOTE: this is a one-directional pre-flight guard only —
    // once this streamer holds the PTY it cannot prevent an external terminal
    // from attaching to the same conversation afterwards.
    // Process enumeration is SLOW on Windows (one CIM/wmic query per candidate
    // pid, seconds when several CLIs are open) and resume is latency-sensitive —
    // the user is waiting on a spawn. Bound it: past the deadline we proceed
    // with no process signals rather than making every resume pay the worst
    // case. jsonl_mtime is the primary signal and is a single stat, so the probe
    // stays useful even when discovery is dropped.
    let discovered: DiscoveredProcess[] = [];
    // Prefer the list GET /api/sessions already keeps warm (15s TTL), including
    // any in-flight refresh — a slightly stale process list is fine for a
    // heuristic pre-flight check, and mobile polls sessions often enough that
    // this is usually a free hit. Bound the wait: past the deadline we proceed
    // with no process signals rather than making every resume pay the worst
    // case. jsonl_mtime is the primary signal and is a single stat, so the probe
    // stays useful even when discovery is dropped.
    try {
      discovered = await Promise.race([
        this.refreshDiscovery(),
        new Promise<DiscoveredProcess[]>((resolve) =>
          setTimeout(() => resolve([]), RESUME_DISCOVERY_TIMEOUT_MS).unref?.(),
        ),
      ]);
    } catch {
      // Discovery is best-effort; the jsonl_mtime signal still applies.
    }
    const busy = conversationBusy({
      // The id another owner's argv would actually carry — for a placeholder
      // that is the bound rollout id, not the one the client asked for.
      conversationId: historyId,
      jsonlPath,
      discovered,
      windowMs: resolveResumeBusyWindowMs(),
      selfPtyEndedAt: this.selfPtyEndedAt.get(sessionId) ?? null,
    });
    // The 409 body reaches the client but nothing recorded why it was answered,
    // so a false positive could only be found by reproducing it.
    if (busy.busy) {
      this.log.info(`[resume] busy ${sessionId.slice(0, 8)} (${busy.detectedBy.join(",")})`, {
        sessionId,
        detectedBy: busy.detectedBy,
        likelyOwner: busy.likelyOwner,
        lastActivityMs: busy.lastActivityMs,
        forced: opts.force === true,
      });
    }
    if (busy.busy && opts.force !== true) {
      return {
        ok: false,
        reason: "conversation_busy",
        detectedBy: busy.detectedBy,
        lastActivityMs: busy.lastActivityMs,
        likelyOwner: busy.likelyOwner,
      };
    }
    if (busy.detectedBy.some((signal) => signal !== "jsonl_mtime")) {
      // Forced past a detected collision — mark the session so JSONL-derived
      // question cards from the shared file are suppressed (they may be authored
      // by the other owner). Cleared when the PTY settles to idle.
      // A fresh mtime alone names no owner: after a restart it is our own last
      // write (selfPtyEndedAt does not survive one), and marking it suppressed
      // every transcript card until the PTY exited.
      this.contendedSessions.add(sessionId);
    }

    // We are about to change what is running, so the discovered-process snapshot
    // is now stale — drop it so the next sessions list re-enumerates. Done AFTER
    // the collision probe, which wants the warm list (a fresh enumeration there
    // costs seconds of wmic on Windows and resume is latency-sensitive).
    this.discoveryCache = null;

    const spawn = this.ptyManager.start(sessionId, {
      provider,
      projectPath,
      ...(additionalPaths.length > 0 && { additionalPaths }),
      projectName: opts.projectName,
      branch: opts.branch,
      // Omitted on every ordinary resume, so argv is unchanged there.
      ...(historyId !== sessionId && { resumeId: historyId }),
      claudeFlags: this.claudeFlags,
      claudeExtraArgs: this.claudeExtraArgs,
      ...(provider !== COPILOT_PROVIDER &&
        provider !== GROK_BUILD_PROVIDER &&
        this.deps.spawnFlagOverrides()),
    });
    let session: ManagedSession;
    try {
      session = await spawn;
    } catch (err) {
      // Muse's own single-writer lock, reported before the session opens.
      if ((err as { code?: unknown }).code !== MUSE_ACTIVE_WRITER_CODE) throw err;
      return { ok: false, reason: "muse_session_active", detectedBy: [], lastActivityMs: null };
    }
    // Carry the binding onto the live session before it is recorded:
    // recordSpawn writes `bound_conversation_id` from this field, so leaving it
    // unset would upsert the row back to NULL and strand the *next* resume.
    if (historyId !== sessionId) session.boundConversationId = historyId;

    this.sessionStore.addManaged(session);
    this.sessionStore.updateManaged(session.id, {
      isSubagent: classification?.isSubagent ?? false,
      parentConversationId: classification?.parentConversationId ?? null,
    });
    this.registryBoot.recordSessionSpawn(session);

    // Codex is the only authority on its writer lock, and it reports the
    // refusal AFTER the process starts. Spawning is therefore not evidence of a
    // successful resume: wait for a bounded ready-or-failed outcome before
    // telling the caller this worked. Claude's resume is unchanged — it has no
    // equivalent lock, and its collision guard is entirely pre-spawn.
    if (provider === CODEX_CLI_PROVIDER) {
      const { outcome, session: settled } = await this.deps.waitForStartupOutcome(
        sessionId,
        resolveCodexStartupTimeoutMs(),
      );
      if (outcome === "failed") {
        const failed = settled ?? this.sessionStore.getManaged(sessionId);
        this.deps.abandonFailedStart(sessionId);
        if (failed?.failureCode === CODEX_ACTIVE_WRITER_CODE) {
          return {
            ok: false,
            reason: "codex_session_active",
            detectedBy: [],
            lastActivityMs: null,
          };
        }
        return {
          ok: false,
          reason: "codex_start_failed",
          failureReason: failed?.failureReason ?? "Codex exited before becoming ready",
        };
      }
    }

    // Watch the conversation's JSONL file for structured events
    void this.sessionWatchers.watchConversationFile(sessionId, historyId);
    if (provider === GROK_BUILD_PROVIDER) {
      this.sessionWatchers.watchForGrokTranscript(sessionId, projectPath);
    }

    // Enrich session metadata and update DB (best-effort bookkeeping; the
    // conversation history is already in the JSONL). Now runs just before the
    // caller writes its response rather than just after — it is a couple of
    // local SQLite reads, on a path whose latency budget was set by seconds of
    // Windows process enumeration, so the move is not measurable.
    this.deps.enrichResumedSessionAsync(sessionId, projectPath, conv);

    // Read AFTER enrichment: it writes to the store, so the 201 body carries
    // sessionName/projectId/message metadata instead of the bare spawn shape.
    const response = this.sessionStore.get(session.id, this.deps.ptyAttachedIds());

    return { ok: true, alreadyRunning: false, session, response };
  }

  async handleSendInput(
    sessionId: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    if (!this.deps.checkSessionInputRateLimit(sessionId)) {
      json(res, 429, { error: "Too many input requests for this session. Please slow down." });
      return;
    }
    // A multi-agent session holds a turn lock (null or an id); a PTY one has none.
    if (this.agentClient && this.sessionStore.getManaged(sessionId)?.currentTurnId !== undefined) {
      const body = await readBody(req);
      const result = await handleSendAgentInput(sessionId, body, {
        sessionStore: this.sessionStore,
        agentClient: this.agentClient,
        agentConfig: this.agentConfig,
        conversationWriter: this.deps.conversationWriter,
        agentRuns: this.deps.agentRuns(),
      });
      json(res, result.status, result.body);
      const session = this.sessionStore.get(sessionId, this.deps.ptyAttachedIds());
      if (result.status === 202 && session) {
        this.wsHub.broadcast({ type: "session_update", session });
      }
      return;
    }
    const body = await readBody(req);
    const { input, keys } = body;
    let clientMessageId: string | undefined;
    try {
      clientMessageId = readClientMessageId(body as Record<string, unknown>);
    } catch (err) {
      json(res, 400, { error: err instanceof Error ? err.message : "Invalid clientMessageId" });
      return;
    }

    // Idempotency (C4). A retry — flaky network, double-tap, client resend on
    // timeout — must not submit the same prompt to the agent twice. Checked
    // before ANY write so a replay never reaches the PTY.
    let idempotencyKey: string | undefined;
    try {
      idempotencyKey = readIdempotencyKey(body as Record<string, unknown>);
    } catch (err) {
      // A client that sent a malformed key believes it has retry protection;
      // proceeding without it silently would be worse than rejecting.
      json(res, 400, { error: err instanceof Error ? err.message : "Invalid idempotencyKey" });
      return;
    }
    if (idempotencyKey) {
      const replayed = this.idempotency.get(sessionId, idempotencyKey);
      if (replayed) {
        this.log.info(`[input.replay] ${sessionId.slice(0, 8)} duplicate idempotencyKey`, {
          event: "input.idempotent_replay",
          sessionId,
        });
        json(res, replayed.status, replayed.body);
        return;
      }
    }

    // A form being answered takes no other bytes, raw keys included. Not recorded
    // in idempotency, so the same send goes through afterwards.
    if (this.ptyManager.isInputLocked(sessionId)) {
      json(res, 409, {
        ok: false,
        reason: "prompt_pending",
        promptKind: "question",
        promptState: "answered",
        error: INPUT_LOCKED_MESSAGE,
      });
      return;
    }

    if (typeof keys === "string") {
      // Raw key bytes (e.g. arrow navigation for interactive prompts).
      // These bypass bracketed-paste wrapping — caller is responsible for
      // sending well-formed escape sequences.
      try {
        this.ptyManager.sendKeys(sessionId, keys);
        const updated = this.sessionStore.get(sessionId, this.deps.ptyAttachedIds());
        if (updated) {
          this.wsHub.broadcast({ type: "session_update", session: updated });
        }
        const result = { status: 200, body: { ok: true } };
        if (idempotencyKey) this.idempotency.set(sessionId, idempotencyKey, result);
        json(res, result.status, result.body);
      } catch (err) {
        const message = err instanceof Error ? err.message : "Failed to send keys";
        json(res, 400, { error: message });
      }
      return;
    }

    if (typeof input !== "string") {
      json(res, 400, { error: "Missing input field" });
      return;
    }

    // Semantic input arbitration. While a permission gate or AskUserQuestion
    // menu is up, the PTY's cursor is on the picker, so composer text would
    // commit the highlighted option (live capture: prose typed over an open
    // card approved a tool call). Refuse before ANY write. `{ keys }` above is
    // deliberately not arbitrated — Esc and arrow nav are how a card is
    // dismissed or navigated. The pending maps are the same authority the
    // answer routes use; no screen re-scrape here, because the Claude scraper
    // would fail open on Codex's synthesized gates. Not recorded in
    // idempotency: a resend of the same key after the card is answered must go
    // through, not replay this refusal.
    //
    // Sweeps expired prompts so their onExpire clears the pending maps before the read below.
    this.promptRegistry.sweepExpired(sessionId);
    // One narrow exception to "no screen re-scrape". A gate whose OSC fired
    // before its options painted is stored with `options: []` and NO promptId
    // (handlePermissionChange opens no record for it), so isLive() below reads
    // it as live forever, and only the detector's close retires it — which
    // pty-manager evaluates only on a pass driven by new PTY output. A screen
    // that went quiet left every later composer send refused indefinitely.
    // For that entry alone, the rendered screen decides: no gate painted means
    // the entry is stale, so clear it the way the detector's close would and
    // let the text through; a gate still painted keeps refusing. The Claude
    // detectors are safe here: only pty-manager's OSC path produces an
    // optionless entry — every Codex card (gateCard, command approval,
    // usage-limit) carries options and therefore a promptId — so this never
    // scrapes a Codex screen.
    const optionless = this.pendingPermission.get(sessionId);
    if (
      optionless &&
      optionless.promptId === undefined &&
      !(await this.anyPermissionGateOnScreen(sessionId)) &&
      // Re-read after the await: a populated repaint may have replaced it.
      this.pendingPermission.get(sessionId) === optionless
    ) {
      this.pendingPermission.delete(sessionId);
      this.pendingPermissionKey.delete(sessionId);
      this.broadcastToSession(sessionId, { type: "permission_cancelled", sessionId });
    }
    // Map membership alone is not authoritative: a prompt closed by a route
    // other than sweepExpired or the answer paths (e.g. prompt_not_found)
    // leaves its pendingPermission/pendingQuestions entry behind with no
    // registry record ever cleaning it up (#757). Only that genuine absence
    // means "gone" — a terminal-but-still-held record (`resolved` awaiting the
    // detector's teardown, `cancelled` from a failed freshness scrape) is left
    // alone: the picker may still be on screen, and #703 already covers why
    // that window keeps refusing.
    const isLive = (promptId: string | undefined): boolean =>
      promptId === undefined || this.promptRegistry.get(promptId) !== null;
    const pendingPermissionEntry = this.pendingPermission.get(sessionId);
    const pendingQuestionEntry = this.pendingQuestions.get(sessionId);
    const openPrompt =
      pendingPermissionEntry && isLive(pendingPermissionEntry.promptId)
        ? "permission"
        : pendingQuestionEntry &&
            // Codex async questions do not own the compose box, so typed
            // replies such as "approved" must still go through.
            !pendingQuestionEntry.codexAsync &&
            // A half-answered form outlives its registry record.
            (pendingQuestionEntry.partlyAnswered || isLive(pendingQuestionEntry.promptId))
          ? "question"
          : null;
    if (openPrompt) {
      // An accepted permission answer writes the keys and resolves the prompt record, but the
      // entry lives on until the detector sees the gate repaint away. Text in that window is
      // still refused — the cursor may still be on the picker — yet "answer the prompt" is the
      // wrong thing to tell someone who just answered it. `resolved` is the only registry state
      // that means the keys were written: a refused answer leaves a `cancelled` record beside a
      // live entry and must keep reading "open". Questions never reach here answered, because
      // both accept paths delete `pendingQuestions` before returning.
      const pendingGate = openPrompt === "permission" ? pendingPermissionEntry : undefined;
      const promptState =
        pendingGate?.promptId !== undefined &&
        this.promptRegistry.get(pendingGate.promptId)?.state === "resolved"
          ? "answered"
          : "open";
      this.log.info(
        `[input.prompt_pending] ${sessionId.slice(0, 8)} kind=${openPrompt} state=${promptState}`,
        {
          event: "input.prompt_pending",
          sessionId,
          promptKind: openPrompt,
          promptState,
        },
      );
      json(res, 409, {
        ok: false,
        reason: "prompt_pending",
        promptKind: openPrompt,
        promptState,
        error:
          promptState === "answered"
            ? "Your answer was sent; wait for the prompt to close before sending text"
            : "A prompt is waiting for an answer; answer or dismiss it before sending text",
      });
      return;
    }

    try {
      const promptCount = this.ptyManager.sendInput(sessionId, input);
      this.dismissCodexAsyncQuestion(sessionId, "legacy");
      // Echoed on the transcript line this prompt produces (clientMessageIds.ts).
      if (clientMessageId) this.deps.clientMessageIds?.enqueue(sessionId, clientMessageId);
      this.sessionStore.updateManaged(sessionId, { promptCount });
      const updated = this.sessionStore.get(sessionId, this.deps.ptyAttachedIds());
      if (updated) {
        this.wsHub.broadcast({ type: "session_update", session: updated });
      }
      // Index the user's new message immediately so it's searchable right away.
      const filePath = this.sessionFileMap.get(sessionId);
      if (filePath) {
        this.scannerManager
          .get()
          .then((scanner) => this.scannerManager.refreshFileAfterWrite(scanner, filePath))
          .then(({ outcome, meta }) => {
            // Post-write, and through the manager rather than straight at the
            // scanner: a direct call would be single-flighted onto whatever
            // parse happened to be running, which may have read the file
            // before this input reached it.
            this.log.info(`scanner.refreshFile: ${outcome === "refreshed" ? "ok" : outcome}`, {
              event: "scanner.refresh",
              sessionId,
              filePath,
              trigger: "sendInput",
              outcome,
              messageCount: meta?.messageCount,
            });
          })
          .catch((err) => {
            this.log.warn("scanner.refreshFile: failed", {
              event: "scanner.refresh_failed",
              sessionId,
              filePath,
              trigger: "sendInput",
              err,
            });
          });
      }
      const result = { status: 200, body: { ok: true, promptCount } };
      // Record only on success: a failed write must stay retryable, otherwise a
      // transient error would be replayed as a permanent one.
      if (idempotencyKey) this.idempotency.set(sessionId, idempotencyKey, result);
      json(res, result.status, result.body);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to send input";
      json(res, 400, { error: message });
    }
  }

  // Live AskUserQuestion detected from the rendered screen (ahead of JSONL).
  // Broadcasts the `question` event immediately and records the content key so
  // the later JSONL flush of the same question is de-duped. We synthesize a
  // screen-scoped toolUseId; the JSONL path overwrites pendingQuestions with the
  // real toolUseId when it lands, so answering works once JSONL catches up.
  // Returns false when the screen is a form this streamer holds, so nothing is
  // announced for it.
  handleLiveQuestion(
    sessionId: string,
    questions: AskQuestion[],
    occurrenceId?: string,
  ): false | undefined {
    if (this.ptyManager.isInputLocked(sessionId)) return false;
    const held = this.pendingQuestions.get(sessionId);
    if (held?.partlyAnswered && isLossyViewOf(questions, held.questions)) return false;
    if (questions.length === 0) return; // unreadable form: the transcript prompt stands alone
    const key = questionContentKey(questions);
    // Unchanged repaint: same content and, when the pty-host names the
    // occurrence, one we already minted a prompt for (the registry keeps it
    // under that id, answered or not, for PROMPT_TERMINAL_RETENTION_MS). The
    // key now outlives an answer (#724), so without the occurrence half a
    // genuinely new host occurrence with identical content would be swallowed
    // by it — the same identity rule handlePermissionChange applies.
    if (
      this.pendingQuestionKey.get(sessionId) === key &&
      (occurrenceId === undefined || this.promptRegistry.get(occurrenceId) !== null)
    ) {
      return; // already shown
    }
    // A repaint of an answered menu can differ enough to miss the key above. The
    // key is held until the menu leaves the screen, so it bounds this check.
    if (
      occurrenceId === undefined &&
      this.pendingQuestionKey.has(sessionId) &&
      !this.pendingQuestions.has(sessionId) &&
      this.answeredQuestions.get(sessionId)?.some((a) => isLossyViewOf(questions, a.questions))
    ) {
      return;
    }
    const toolUseId = `screen:${sessionId}:${createHash("sha256").update(key).digest("hex").slice(0, 12)}`;
    const prior = this.pendingQuestions.get(sessionId);
    const priorPrompt = prior ? this.promptRegistry.get(prior.promptId) : null;
    // The transcript prompt is authoritative: a scrape of the same form is a
    // lossy view of it and must not replace it (#730). The key is recorded so
    // repaints, and the menu still painted after an answer, dedupe above. A
    // scrape of a DIFFERENT question is the TUI having moved on and still wins.
    if (
      prior &&
      priorPrompt?.provenance.source === "transcript" &&
      (priorPrompt.state === "open" || priorPrompt.state === "updated") &&
      isLossyViewOf(questions, prior.questions)
    ) {
      this.pendingQuestionKey.set(sessionId, key);
      return;
    }
    if (priorPrompt?.state === "open" || priorPrompt?.state === "updated") {
      this.promptRegistry.transition(priorPrompt.promptId, "cancelled", "replaced");
    }
    const prompt = this.promptRegistry.open(
      questionPromptDraft(sessionId, questions, "screen"),
      this.questionAnswerAdapter(sessionId),
      occurrenceId,
    );
    this.pendingQuestions.set(sessionId, {
      toolUseId,
      questions,
      origin: "pty",
      promptId: prompt.promptId,
    });
    this.pendingQuestionKey.set(sessionId, key);
    // Counterpart to ws.broadcast_permission below. Shape only — question and
    // option TEXT must never enter logs, same rule the detectors follow. The
    // absence of this line is what made a client-scraped card indistinguishable
    // from one this server sent (#823).
    const subscriberCount = this.sessionSubscribers.get(sessionId)?.size ?? 0;
    this.log.info(
      `[ws.broadcast_question] ${sessionId.slice(0, 8)} subscribers=${subscriberCount}`,
      {
        event: "ws.broadcast_question",
        sessionId,
        subscriberCount,
        origin: "screen",
        questionCount: questions.length,
        optionCount: questions[0]?.options.length ?? 0,
      },
    );
    this.broadcastToSession(sessionId, { type: "question", sessionId, toolUseId, questions });
  }

  handleJsonlQuestion(
    sessionId: string,
    toolUseId: string,
    questions: AskQuestion[],
    origin: "pty" | "jsonl",
    codexAsync = false,
  ): void {
    // The prompt being answered must not be replaced under the keys.
    if (this.ptyManager.isInputLocked(sessionId)) return;
    const prior = this.pendingQuestions.get(sessionId);
    const sameQuestion =
      prior !== undefined &&
      questionContentKey(prior.questions) === questionContentKey(questions) &&
      // A later call repeating a half-answered form is a new prompt.
      !(prior.partlyAnswered && prior.toolUseId !== toolUseId);
    let prompt: Prompt;
    if (sameQuestion) {
      const current = this.promptRegistry.get(prior.promptId);
      prompt =
        current?.provenance.source === "transcript"
          ? current
          : this.promptRegistry.update(
              prior.promptId,
              questionPromptDraft(sessionId, questions, "transcript"),
              this.questionAnswerAdapter(sessionId),
            );
    } else {
      const priorPrompt = prior ? this.promptRegistry.get(prior.promptId) : null;
      if (priorPrompt?.state === "open" || priorPrompt?.state === "updated") {
        this.promptRegistry.transition(priorPrompt.promptId, "cancelled", "replaced");
      }
      prompt = this.promptRegistry.open(
        questionPromptDraft(sessionId, questions, "transcript"),
        this.questionAnswerAdapter(sessionId),
      );
    }
    this.pendingQuestions.set(sessionId, {
      toolUseId,
      questions,
      origin,
      promptId: prompt.promptId,
      ...(codexAsync ? { codexAsync: true } : {}),
      ...(sameQuestion && prior.partlyAnswered && { partlyAnswered: true }),
    });
    // No broadcast on this path — the card reaches the client on the next
    // GET /api/sessions/:id — so without this the question is pending with
    // nothing at all in the log.
    this.log.info(`[question.pending] ${sessionId.slice(0, 8)} origin=${origin}`, {
      event: "question.pending",
      sessionId,
      origin,
      questionCount: questions.length,
      optionCount: questions[0]?.options.length ?? 0,
    });
  }

  // Permission gate opened/closed (OSC 777 + scraped options). Broadcasts the
  // additive `permission` / `permission_cancelled` events. Mobile answers by
  // sending the chosen option index via /input { keys } (e.g. "2\r").
  handlePermissionChange(
    sessionId: string,
    gate: {
      prompt?: string;
      detail?: string;
      options: PermissionOption[];
      cursor?: number;
    } | null,
    occurrenceId?: string,
  ): false | undefined {
    // The review screen of a form being answered reads as a two-option menu.
    if (this.ptyManager.isInputLocked(sessionId)) return false;
    if (gate === null) {
      const prior = this.pendingPermission.get(sessionId);
      if (!prior) return;
      // providerClosed, not transition: on a scraped gate the answer keys are
      // what removed the box, and sendKeys fires this synchronously from inside
      // the write. Deferring it there lets the answer settle `resolved`; a close
      // with no answer in flight still cancels here, unchanged. The broadcast
      // below is unconditional either way — the box IS gone, and a legacy client
      // must be told so whichever way the record settles.
      if (prior.promptId) this.promptRegistry.providerClosed(prior.promptId, "provider_closed");
      this.pendingPermission.delete(sessionId);
      this.pendingPermissionKey.delete(sessionId);
      this.broadcastToSession(sessionId, { type: "permission_cancelled", sessionId });
      return undefined;
    }
    const key = permissionContentKey(gate);
    const prior = this.pendingPermission.get(sessionId);
    const priorPromptId = prior?.promptId;
    if (
      this.pendingPermissionKey.get(sessionId) === key &&
      (occurrenceId === undefined || prior?.occurrenceId === occurrenceId)
    ) {
      return; // unchanged repaint
    }
    // Server-owned instance id. permissionGateKey is content-derived and cannot
    // tell two consecutive identical gates apart; this can. The same identity
    // as the pending gate (cursor moved, repaint) keeps its id; anything else —
    // first open, different content, reopen after a close — is a new instance.
    //
    // Occurrence is compared to OCCURRENCE, never to promptId. The two were
    // equal by construction until open() began minting a fresh id for a
    // replayed occurrence held by a terminal record: after such a reopen the
    // entry carries the new id while the host still sends the original
    // occurrence (host.ts keeps it while permissionGateKey is unchanged, and
    // that key excludes the cursor), so comparing against promptId made every
    // later repaint a new instance — a cancel+open pair per paint, a new
    // gateId on the wire, and any in-flight answer settling prompt_cancelled.
    // `priorPromptId !== undefined` stays: it guards the registry lookup
    // below, which is a separate question from identity.
    const samePrompt =
      prior &&
      priorPromptId !== undefined &&
      permissionGateKey(prior) === permissionGateKey(gate) &&
      (occurrenceId === undefined || prior.occurrenceId === occurrenceId);
    if (prior && !samePrompt) {
      const priorPrompt = prior.promptId ? this.promptRegistry.get(prior.promptId) : null;
      if (priorPrompt?.state === "open" || priorPrompt?.state === "updated") {
        this.promptRegistry.transition(priorPrompt.promptId, "cancelled", "replaced");
      }
    }
    const prompt =
      gate.options.length === 0
        ? null
        : samePrompt
          ? this.promptRegistry.get(priorPromptId)
          : this.promptRegistry.open(
              permissionPromptDraft(sessionId, gate),
              this.permissionAnswerAdapter(sessionId),
              occurrenceId,
            );
    if (samePrompt && !prompt) throw new Error("Pending permission prompt disappeared");
    const gateId = prompt?.promptId ?? occurrenceId ?? prior?.gateId ?? randomUUID();
    this.pendingPermission.set(sessionId, {
      ...gate,
      gateId,
      ...(prompt ? { promptId: prompt.promptId } : {}),
      ...(occurrenceId !== undefined ? { occurrenceId } : {}),
    });
    this.pendingPermissionKey.set(sessionId, key);
    const subscriberCount = this.sessionSubscribers.get(sessionId)?.size ?? 0;
    this.log.info(
      `[ws.broadcast_permission] ${sessionId.slice(0, 8)} subscribers=${subscriberCount}`,
      { event: "ws.broadcast_permission", sessionId, subscriberCount },
    );
    this.broadcastToSession(sessionId, {
      type: "permission",
      sessionId,
      ...(gate.prompt ? { prompt: gate.prompt } : {}),
      ...(gate.detail ? { detail: gate.detail } : {}),
      options: gate.options,
      ...(gate.cursor !== undefined ? { cursor: gate.cursor } : {}),
      contentKey: permissionGateKey(gate),
      gateId,
    });
  }

  private permissionAnswerAdapter(sessionId: string): PromptAnswerAdapter {
    return async ({ prompt, answer }): Promise<PromptAdapterResult> => {
      const gate = this.pendingPermission.get(sessionId);
      if (!gate || gate.promptId !== prompt.promptId) {
        return {
          ok: false,
          code: "prompt_unavailable",
          terminal: { state: "unavailable", reason: "provider_prompt_missing" },
        };
      }
      const response = answer.responses[0];
      const selectedId = response?.optionIds?.[0];
      const selectedIndex = prompt.questions[0]?.options.findIndex(
        (option) => option.optionId === selectedId,
      );
      if (selectedIndex === undefined || selectedIndex < 0) {
        return { ok: false, code: "unknown_option" };
      }
      const option = gate.options[selectedIndex];
      if (!option) return { ok: false, code: "unknown_option" };
      if (!(await this.permissionGateStillOpen(sessionId, permissionGateKey(gate)))) {
        // The terminal below settles the registry record, but nothing else
        // retires pendingPermission, so /input kept refusing text beside a
        // cancelled record until retention swept it (the legacy route's
        // gateClosed() clears it). Clear it here too — but only when NO gate is
        // painted: a scrape also fails when a different gate has taken the
        // screen before the detector announced it, and this entry is then what
        // keeps composer text off that live gate (#703). The entry must still
        // be THIS prompt, before and after the await: a newer gate that was
        // registered meanwhile is live and must stay.
        if (
          this.pendingPermission.get(sessionId)?.promptId === prompt.promptId &&
          !(await this.anyPermissionGateOnScreen(sessionId)) &&
          this.pendingPermission.get(sessionId)?.promptId === prompt.promptId
        ) {
          this.pendingPermission.delete(sessionId);
          this.pendingPermissionKey.delete(sessionId);
          this.broadcastToSession(sessionId, { type: "permission_cancelled", sessionId });
        }
        return {
          ok: false,
          code: "prompt_cancelled",
          terminal: { state: "cancelled", reason: "provider_closed" },
        };
      }
      if (this.pendingPermission.get(sessionId)?.promptId !== prompt.promptId) {
        return { ok: false, code: "prompt_cancelled" };
      }
      try {
        this.ptyManager.sendKeys(
          sessionId,
          option.answerKeys ?? permissionAnswerKeys(option.index),
        );
      } catch {
        return { ok: false, code: "provider_error" };
      }
      return { ok: true };
    };
  }

  private questionAnswerAdapter(sessionId: string): PromptAnswerAdapter {
    return async ({ prompt, answer }): Promise<PromptAdapterResult> => {
      const pending = this.pendingQuestions.get(sessionId);
      if (!pending || pending.promptId !== prompt.promptId) {
        return {
          ok: false,
          code: "prompt_unavailable",
          terminal: { state: "unavailable", reason: "provider_prompt_missing" },
        };
      }
      if (pending.codexAsync) {
        return this.answerCodexAsyncQuestion(sessionId, pending, prompt, answer);
      }
      if (prompt.questions.length > 1) {
        return this.answerQuestionForm(sessionId, pending, prompt, answer);
      }
      const answers: Record<string, AnswerValue> = {};
      for (const question of prompt.questions) {
        const response = answer.responses.find((item) => item.questionId === question.questionId);
        if (typeof response?.text === "string") {
          answers[question.text] = { other: response.text };
        } else if (response?.chatAbout === true) {
          answers[question.text] = CHAT_ROW;
        } else if (response?.optionIds) {
          answers[question.text] = response.optionIds.map((optionId) => {
            const option = question.options.find((item) => item.optionId === optionId);
            return option?.label ?? "";
          });
        } else {
          return { ok: false, code: "unsupported_prompt_shape" };
        }
      }
      const resolution = resolveAnswer(pending, {
        toolUseId: pending.toolUseId,
        answers,
      });
      if (!resolution.ok) {
        const code =
          resolution.reason === "unknown_option" ||
          resolution.reason === "incomplete_answer" ||
          resolution.reason === "unsupported_prompt_shape"
            ? resolution.reason
            : "prompt_unavailable";
        return { ok: false, code };
      }
      const keys = await this.keysOnScreen(sessionId, resolution);
      if (!(await this.questionMenuStillOpen(sessionId))) {
        this.pendingQuestions.delete(sessionId);
        this.pendingQuestionKey.delete(sessionId);
        this.broadcastToSession(sessionId, {
          type: "question_cancelled",
          sessionId,
          toolUseId: pending.toolUseId,
        });
        return {
          ok: false,
          code: "prompt_cancelled",
          terminal: { state: "cancelled", reason: "provider_closed" },
        };
      }
      if (this.pendingQuestions.get(sessionId)?.promptId !== prompt.promptId) {
        return { ok: false, code: "prompt_cancelled" };
      }
      try {
        if ("freeText" in resolution) {
          const outcome = await this.typeIntoQuestion(
            sessionId,
            pending.toolUseId,
            resolution.freeText,
          );
          if (outcome === "gone") return { ok: false, code: "prompt_cancelled" };
          if (outcome === "timeout") return { ok: false, code: "provider_error" };
        } else {
          this.ptyManager.sendKeys(sessionId, keys);
        }
      } catch {
        return { ok: false, code: "provider_error" };
      }
      // pendingQuestionKey is KEPT, exactly as the legacy /answer route keeps
      // it: a menu still painted after its answer must dedupe as a repaint, not
      // re-mint as a fresh open prompt for a question already answered (#724).
      // The menu leaving the screen clears it (onLiveQuestionGone), as does exit.
      this.rememberAnswered(sessionId, pending.questions);
      this.pendingQuestions.delete(sessionId);
      this.broadcastToSession(sessionId, {
        type: "question_cancelled",
        sessionId,
        toolUseId: pending.toolUseId,
      });
      return { ok: true };
    };
  }

  /** A multi-question form this streamer is typing into, or stopped partway through. */
  isFormHeld(sessionId: string): boolean {
    return (
      this.ptyManager.isInputLocked(sessionId) ||
      this.pendingQuestions.get(sessionId)?.partlyAnswered === true
    );
  }

  /**
   * Answer a multi-question form one screen-verified key at a time (see
   * driveQuestionForm). Nothing else may write to the session meanwhile. A form
   * that does not fit gets a taller terminal, restored on every exit.
   */
  private async answerQuestionForm(
    sessionId: string,
    pending: PendingQuestion,
    prompt: Prompt,
    answer: PromptAnswer,
  ): Promise<PromptAdapterResult> {
    // By position: two questions may share a header. The registry has validated
    // completeness and ids; the driver refuses an empty selection.
    const selections = prompt.questions.map((question) => {
      const response = answer.responses.find((item) => item.questionId === question.questionId);
      return (response?.optionIds ?? []).map((id) =>
        question.options.findIndex((o) => o.optionId === id),
      );
    });

    const { sessionGeometry } = this.deps;
    const chosen = sessionGeometry.get(sessionId);
    const before = chosen ?? { cols: PTY_COLS, rows: PTY_ROWS };
    let rows = before.rows;
    const input = this.ptyManager.lockInput(sessionId);
    const resize = (size: { cols: number; rows: number }) => {
      input.resize(size.cols, size.rows);
      sessionGeometry.set(sessionId, size);
      this.wsHub.broadcast({ type: "terminal_resize", sessionId, ...size });
    };
    let result: DriveResult;
    try {
      result = await driveQuestionForm(
        {
          read: () => this.ptyManager.getOutputLines(sessionId, rows),
          write: (key, submits) => (submits ? input.sendKeys(key) : input.sendRawKeys(key)),
          grow: () => {
            rows = Math.max(FORM_ROWS, before.rows);
            resize({ cols: before.cols, rows });
          },
        },
        pending.questions,
        selections,
        this.deps.multiAnswerTiming ?? FORM_TIMING,
      );
    } catch {
      // The driver throws only before its first key.
      return { ok: false, code: "provider_error" };
    } finally {
      input.release();
      if (rows !== before.rows && this.ptyManager.hasSession(sessionId)) {
        try {
          resize(before);
          if (!chosen) sessionGeometry.delete(sessionId);
        } catch (err) {
          // The drive's result stands: the keys are already written or not.
          this.log.warn(`[question.form] ${sessionId.slice(0, 8)} size not restored`, {
            event: "question.form_restore_failed",
            sessionId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    this.log.info(`[question.form] ${sessionId.slice(0, 8)} outcome=${result.outcome}`, {
      event: "question.form",
      sessionId,
      questionCount: pending.questions.length,
      outcome: result.outcome,
      // Names a step or a refusal, never question or option text.
      reason: result.outcome === "answered" ? undefined : result.reason,
    });
    if (result.outcome === "refused") {
      // A form the user moved in the terminal can be answered once it is back, so
      // not `prompt_unavailable`: clients read that as closed.
      return {
        ok: false,
        code: result.reason === "not_on_screen" ? "form_not_ready" : "unsupported_prompt_shape",
      };
    }
    this.broadcastToSession(sessionId, {
      type: "question_cancelled",
      sessionId,
      toolUseId: pending.toolUseId,
    });
    if (result.outcome === "partial") {
      pending.partlyAnswered = true;
      return {
        ok: false,
        code: "partly_answered",
        terminal: { state: "unavailable", reason: "partly_answered" },
      };
    }
    this.pendingQuestions.delete(sessionId);
    // The drive saw the form close, so there is no painted menu left to dedupe.
    this.pendingQuestionKey.delete(sessionId);
    return { ok: true };
  }

  /**
   * Answer a permission gate — the validated counterpart of POST /:id/input.
   *
   * `/input` is a raw-bytes conduit (arrow-key nav uses it too) and stays that
   * way; this route is the semantic one, mirroring the /answer split. Two
   * things make it more than validation theatre:
   *
   *   - The client sends `{ contentKey, optionIndex }` and NO keystrokes. The
   *     keys are derived here from our own copy of the gate, so the client's
   *     key-derivation can never drift from the server's.
   *   - `optionIndex` is a 0-based POSITION in the frame's `options[]`, NOT
   *     `options[].index` (the digit painted on screen, 1-based and not always
   *     contiguous). Both are small integers, so a client sending the digit
   *     selects a different option — on "1. Yes / 2. Yes, don't ask again" the
   *     digit for "Yes" is the position of "don't ask again". Optional
   *     `optionLabel` binds the answer to the option the client displayed: when
   *     present it must equal `options[optionIndex].label` or the answer is
   *     refused as unknown_option. Absent, the position alone is trusted
   *     (released clients).
   *   - `gateId` is required and pins the answer to one gate instance; an answer
   *     without it is refused 400 `gate_id_required`. Optional `contentKey`
   *     additionally binds the content. `isPermissionAnswer`
   *     matches structurally, and approval gates repeat constantly ("2. Yes /
   *     3. No" for every tool call), so without this a delayed answer to gate A
   *     could be written as gate B's answer — a user approving a bash command
   *     they never saw, with a 200 and a normal permission_cancelled. Treat the
   *     check as a security boundary.
   *
   * Every refusal happens BEFORE sendKeys. On success we deliberately broadcast
   * nothing: the PTY-side close (isPermissionAnswer in pty-manager) recognises
   * the bytes we just wrote and fires permission_cancelled itself.
   */
  async handlePermissionAnswer(
    sessionId: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const body = await readBody(req);
    const contentKey = body?.contentKey;
    const optionIndex = body?.optionIndex;
    const gateId = body?.gateId;
    const optionLabel = body?.optionLabel;
    const text = body?.text;
    // contentKey may be left out when gateId is sent: a notification's Allow /
    // Deny buttons answer with gateId alone, because contentKey embeds the
    // gate's detail (the command) and must not travel through a push relay.
    // gateId is enough on its own — a gate whose content changes gets a new
    // one (handlePermissionChange) — so the checks below lose nothing.
    if (
      (contentKey !== undefined && typeof contentKey !== "string") ||
      (contentKey === undefined && typeof gateId !== "string") ||
      !Number.isInteger(optionIndex) ||
      optionIndex < 0
    ) {
      json(res, 400, {
        ok: false,
        reason: "Expected { gateId: string, contentKey?: string, optionIndex: number }",
      });
      return;
    }
    if (gateId === undefined) {
      // contentKey alone names a gate by its content, and approval gates repeat
      // ("2. Yes / 3. No" for every tool call), so it cannot say WHICH instance
      // the client saw. Refuse with a reason the client can act on.
      json(res, 400, { ok: false, reason: "gate_id_required" });
      return;
    }
    if (typeof gateId !== "string") {
      json(res, 400, { ok: false, reason: "Expected gateId to be a string" });
      return;
    }
    if (optionLabel !== undefined && typeof optionLabel !== "string") {
      json(res, 400, { ok: false, reason: "Expected optionLabel to be a string" });
      return;
    }
    if (text !== undefined && typeof text !== "string") {
      json(res, 400, { ok: false, reason: "Expected text to be a string" });
      return;
    }

    // The client's card is dead. Clear it everywhere — permission_cancelled is
    // unconditional here (a no-op for clients showing nothing) because a client
    // that got this far believes a gate is up and must be told it isn't.
    const gateClosed = (): void => {
      const pending = this.pendingPermission.get(sessionId);
      const prompt = pending?.promptId ? this.promptRegistry.get(pending.promptId) : null;
      if (prompt?.state === "open" || prompt?.state === "updated") {
        this.promptRegistry.transition(prompt.promptId, "cancelled", "provider_closed");
      }
      this.pendingPermission.delete(sessionId);
      this.pendingPermissionKey.delete(sessionId);
      this.broadcastToSession(sessionId, { type: "permission_cancelled", sessionId });
      json(res, 409, { ok: false, reason: "gate_closed" });
    };

    // Cheapest first, screen scrape last. Every branch below returns before
    // sendKeys — that ordering is the point of the route.
    const gate = this.pendingPermission.get(sessionId);
    if (!gate) {
      gateClosed();
      return;
    }
    // Instance check. A stale gateId means the client is answering a gate that
    // has since closed and reopened — possibly with identical content, which
    // contentKey alone would wave through. Refuse quietly, exactly like the
    // content mismatch below: the live gate is fine and must stay up.
    if (gateId !== gate.gateId) {
      json(res, 409, { ok: false, reason: "gate_mismatch" });
      return;
    }
    // A DIFFERENT gate is open, and it is legitimately on screen. Refuse, but
    // broadcast nothing: permission_cancelled is session-wide, so it would
    // clear a live card on every client, and the pendingPermissionKey dedupe
    // means the repaint that would restore it may never come — a gate is a
    // waiting screen. The requesting client clears from the reason instead.
    // (Same shape as resolveAnswer's tool_use_mismatch, which also stays quiet.)
    if (contentKey !== undefined && permissionGateKey(gate) !== contentKey) {
      json(res, 409, { ok: false, reason: "gate_mismatch" });
      return;
    }
    const option = gate.options[optionIndex];
    if (!option) {
      json(res, 409, { ok: false, reason: "unknown_option" });
      return;
    }
    // Option check. contentKey and gateId pin the gate, not the choice: a
    // client that sent options[].index instead of a position lands on another
    // option of the SAME gate — possibly a persistent grant. Quiet, like
    // unknown_option: the gate itself is fine and must stay up.
    if (optionLabel !== undefined && option.label !== optionLabel) {
      json(res, 409, { ok: false, reason: "unknown_option" });
      return;
    }
    // Only an option that tries again takes a note (KTD17); a terminal gate's never does.
    if (text !== undefined && !option.acceptsNote) {
      json(res, 400, { ok: false, reason: "note_not_accepted" });
      return;
    }
    // A multi-agent sign-off gate has no screen: the worker's turn workflow
    // takes the answer as a signal, and its gate_closed event retires the card.
    if (gate.agentTurnId) {
      try {
        if (!this.agentClient) throw new Error("multi-agent mode not enabled");
        await this.agentClient.sendGateAnswer(gate.agentTurnId, {
          gateId,
          optionIndex,
          ...(text && { text }),
        });
      } catch (err) {
        json(res, 503, {
          ok: false,
          reason: err instanceof Error ? err.message : "Failed to send answer",
        });
        return;
      }
      endSignoffPrompt(
        this.promptRegistry,
        sessionId,
        gate.promptId,
        "resolved",
        "answered_legacy",
      );
      json(res, 200, { ok: true });
      return;
    }
    // Our copy agrees; now ask the screen, which is fresher than the map — for
    // Claude. Codex gates are synthesized by its runner from its own TUI
    // patterns, and the Claude box scraper never matches a Codex screen, so
    // asking it refused every Codex answer as gate_closed. The Codex runner
    // clears the pending gate itself when the dialog leaves the screen, so for
    // Codex the map is the authority and gateId carries instance identity.
    // Copilot's cards are raised and retired by its runner the same way; for
    // those permissionGateStillOpen flushes the screen and re-reads the map.
    if (!(await this.permissionGateStillOpen(sessionId, contentKey ?? permissionGateKey(gate)))) {
      gateClosed();
      return;
    }

    try {
      // Same self-close as the prompt route: these keys remove the box, so
      // sendKeys tears the record down from inside the write and the resolve
      // below used to find it already `cancelled` — a 200 over a cancelled
      // record, invisible because this route's status never reads the registry.
      this.promptRegistry.whileAnswering(gate.promptId ?? "", () =>
        this.ptyManager.sendKeys(
          sessionId,
          option.answerKeys ?? permissionAnswerKeys(option.index),
        ),
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to send answer";
      json(res, 400, { ok: false, reason: message });
      return;
    }
    const normalized = gate.promptId ? this.promptRegistry.get(gate.promptId) : null;
    if (normalized?.state === "open" || normalized?.state === "updated") {
      this.promptRegistry.transition(normalized.promptId, "resolved", "answered_legacy");
    }
    json(res, 200, { ok: true });
  }

  /**
   * Is THIS gate still the one on screen?
   *
   * Deliberately stricter than questionMenuStillOpen's "is a menu up": the
   * staleness window this exists to cover (the ~300ms scrape throttle plus the
   * wait for the next PTY chunk) is exactly where pendingPermission still says
   * gate A while the screen has moved to gate B — and since approval gates
   * repeat their shape, "some gate is open" would wave that through.
   *
   * Reads 60 lines because that is the window the detector that produced the
   * pending gate uses (pty-manager's scrape); `detail` walks up to 6 lines
   * above the prompt, so a shorter window can truncate it and manufacture a
   * mismatch on a healthy gate.
   *
   * Best-effort, like questionMenuStillOpen: a session we hold no PTY for, or
   * one that raced away mid-read, is not ours to veto.
   */
  private async permissionGateStillOpen(sessionId: string, contentKey: string): Promise<boolean> {
    if (!this.ptyManager.hasSession(sessionId)) return true;
    // A runner-owned card has no scraper to ask, so the pending map stays the
    // authority. But a repaint that is queued in the screen and not yet parsed
    // has not reached the map: flush the screen first, so the runner announces
    // a changed or closed card before the answer's keys are written (#1085).
    if (runnerOwnsGates(this.sessionStore.getManaged(sessionId)?.provider)) {
      try {
        await this.ptyManager.getOutputLines(sessionId, 1);
      } catch {
        return true;
      }
      const live = this.pendingPermission.get(sessionId);
      return live !== undefined && permissionGateKey(live) === contentKey;
    }
    try {
      const lines = await this.ptyManager.getOutputLines(sessionId, 60);
      // Both producers of a Claude-session gate, not just the box scraper: a
      // card raised by detectShellPrompt (`read -p "[y/N]"`, "press Enter") is
      // never a Claude box, so checking scrapePermissionGate alone refused every
      // answer to one as closed and its Continue could never write the \r.
      // Every producer of a Claude-session gate, not just the box scraper: a
      // card raised by detectShellPrompt, or the unnumbered startup choices
      // (workspace trust) that no numbered scraper can see, would otherwise be
      // refused as closed and its answer keys never written.
      return [
        scrapePermissionGate(lines),
        detectShellPrompt(lines),
        detectStartupChoiceGate(lines),
      ].some((onScreen) => onScreen !== null && permissionGateKey(onScreen) === contentKey);
    } catch {
      return true;
    }
  }

  /**
   * Is ANY Claude permission gate painted? Not permissionGateStillOpen's "is
   * THIS gate": an optionless entry has no content to compare against. The test
   * is "a gate detector sees one, or an option block is still painted with no
   * composer rule below it" (gateBlockStillPainted), so a half-painted gate
   * still counts but a numbered list in prose above the composer does not. A shell prompt counts too: pty-manager raises it
   * as a card, and composer text typed over a `[y/N]` answers it. Best-effort
   * in the direction opposite to the answer routes: this may only UNBLOCK
   * input, so a session with no PTY, or a read that fails, reports a gate.
   */
  private async anyPermissionGateOnScreen(sessionId: string): Promise<boolean> {
    if (!this.ptyManager.hasSession(sessionId)) return true;
    try {
      const lines = await this.ptyManager.getOutputLines(sessionId, 60);
      return (
        detectGateScreen(lines) !== null ||
        gateBlockStillPainted(lines) ||
        detectShellPrompt(lines) !== null ||
        // The unnumbered startup choices (workspace trust) are a gate too, and
        // none of the scrapers above can see them — without this an answer to
        // one would be refused as "no gate on screen".
        detectStartupChoiceGate(lines) !== null
      );
    } catch {
      return true;
    }
  }

  /** Deliberately narrower than /input { keys }: fixed actions, no arbitrary bytes. */
  async handleRawKey(sessionId: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const parsed = RawKeySchema.safeParse(await readBody(req));
    if (!parsed.success) {
      json(res, 400, { ok: false, code: "invalid_raw_key" });
      return;
    }
    const { action, promptId, confirm } = parsed.data;
    if (!this.ptyManager.hasSession(sessionId) || this.ptyManager.isInputLocked(sessionId)) {
      json(res, 409, { ok: false, code: "raw_key_unavailable" });
      return;
    }
    let focused:
      | { kind: "permission"; promptId: string; contentKey: string }
      | { kind: "question"; promptId: string; toolUseId: string }
      | null = null;
    // Binding is opt-in on the payload, not implied by the action. Every other
    // action must name its prompt (the `!promptId` refusal below); Escape may,
    // and when it does it gets the same arbitration. Without it, a card's
    // Cancel whose gate already closed lands at Claude's prompt and interrupts
    // the turn the user is waiting on. Escape WITHOUT a promptId stays exactly
    // as blind as before: the raw-keyboard Esc key and mobile's "interrupt the
    // agent" action have no prompt to name and rely on that.
    if (action !== "escape" || promptId !== undefined) {
      // Pending maps can retain a prompt after its registry record expired or
      // was retired by another route. Sweep first, then only let a live
      // registry record authorize bytes to reach the PTY.
      this.promptRegistry.sweepExpired(sessionId);
      // The PTY cursor is on a permission gate when both maps coexist. This is
      // the same arbitration order as composer input; accepting the question
      // id here would send navigation to a different focused dialog.
      const permission = this.pendingPermission.get(sessionId);
      const question = this.pendingQuestions.get(sessionId);
      const livePermission = permission?.promptId
        ? this.promptRegistry.get(permission.promptId)
        : null;
      const liveQuestion = question?.promptId ? this.promptRegistry.get(question.promptId) : null;
      if (
        permission?.promptId &&
        (livePermission?.state === "open" || livePermission?.state === "updated")
      ) {
        focused = {
          kind: "permission",
          promptId: permission.promptId,
          contentKey: permissionGateKey(permission),
        };
      } else if (
        question?.promptId &&
        (liveQuestion?.state === "open" || liveQuestion?.state === "updated")
      ) {
        focused = { kind: "question", promptId: question.promptId, toolUseId: question.toolUseId };
      }
      if (!promptId || promptId !== focused?.promptId) {
        json(res, 409, { ok: false, code: "raw_key_stale" });
        return;
      }
      if (action === "enter" && confirm !== true) {
        json(res, 400, { ok: false, code: "raw_key_confirmation_required" });
        return;
      }
      // The registry is only an event record; a host-keyboard answer, Esc, or
      // the next PTY repaint can leave it open briefly after its picker has
      // gone. Use the same rendered-screen checks as the answer routes before
      // navigation reaches whatever the terminal is showing now.
      if (focused?.kind === "question" && !(await this.questionMenuStillOpen(sessionId))) {
        const pending = this.pendingQuestions.get(sessionId);
        if (pending?.promptId === focused.promptId) {
          const prompt = this.promptRegistry.get(focused.promptId);
          if (prompt?.state === "open" || prompt?.state === "updated") {
            this.promptRegistry.transition(prompt.promptId, "cancelled", "provider_closed");
          }
          this.pendingQuestions.delete(sessionId);
          this.pendingQuestionKey.delete(sessionId);
          this.broadcastToSession(sessionId, {
            type: "question_cancelled",
            sessionId,
            toolUseId: focused.toolUseId,
          });
        }
        json(res, 409, { ok: false, code: "raw_key_stale" });
        return;
      }
      if (
        focused?.kind === "permission" &&
        !(await this.permissionGateStillOpen(sessionId, focused.contentKey))
      ) {
        const pending = this.pendingPermission.get(sessionId);
        if (pending?.promptId === focused.promptId) {
          const prompt = this.promptRegistry.get(focused.promptId);
          if (prompt?.state === "open" || prompt?.state === "updated") {
            this.promptRegistry.transition(prompt.promptId, "cancelled", "provider_closed");
          }
          this.pendingPermission.delete(sessionId);
          this.pendingPermissionKey.delete(sessionId);
          this.broadcastToSession(sessionId, { type: "permission_cancelled", sessionId });
        }
        json(res, 409, { ok: false, code: "raw_key_stale" });
        return;
      }
    }
    try {
      if (action === "enter") {
        // Enter commits the selected option, so it is user input rather than
        // navigation: mark waiting_input → running before retiring the prompt.
        this.ptyManager.sendKeys(sessionId, RAW_KEY_BYTES[action]);
      } else {
        this.ptyManager.sendRawKeys(sessionId, RAW_KEY_BYTES[action]);
      }
      // A bound Escape retires its prompt as deterministically as Enter does,
      // but as `cancelled`: Esc dismisses the prompt, it does not answer it.
      // Clearing the dedupe key below is deliberate (for a question, on Escape
      // only — see there): if the key did not take and the box is still
      // painted, the detector must be able to show the card again — a gate
      // still on screen must never stay hidden.
      if (focused && (action === "enter" || action === "escape")) {
        const normalized = this.promptRegistry.get(focused.promptId);
        if (normalized?.state === "open" || normalized?.state === "updated") {
          if (action === "enter") {
            this.promptRegistry.transition(normalized.promptId, "resolved", "raw_key_enter");
          } else {
            this.promptRegistry.transition(normalized.promptId, "cancelled", "raw_key_escape");
          }
        }
        if (focused.kind === "permission") {
          this.pendingPermission.delete(sessionId);
          this.pendingPermissionKey.delete(sessionId);
          this.broadcastToSession(sessionId, { type: "permission_cancelled", sessionId });
        } else {
          this.pendingQuestions.delete(sessionId);
          // An answered menu keeps its key like every other answer path, so a
          // still-painted repaint does not re-mint it (#724). Escape answered
          // nothing: a menu it failed to close must be able to show again.
          if (action === "escape") this.pendingQuestionKey.delete(sessionId);
          this.broadcastToSession(sessionId, {
            type: "question_cancelled",
            sessionId,
            toolUseId: focused.toolUseId,
          });
        }
      }
      json(res, 200, { ok: true });
    } catch {
      json(res, 409, { ok: false, code: "raw_key_unavailable" });
    }
  }

  private dismissCodexAsyncQuestion(sessionId: string, route: "legacy" | "registry"): void {
    const pending = this.pendingQuestions.get(sessionId);
    if (!pending?.codexAsync) return;
    this.rememberAnswered(sessionId, pending.questions);
    this.pendingQuestions.delete(sessionId);
    this.pendingQuestionKey.delete(sessionId);
    // The registry resolves its own answer after the adapter returns. Resolving
    // it inside the adapter makes a successful write return already_resolved.
    if (route === "legacy") {
      const prompt = pending.promptId ? this.promptRegistry.get(pending.promptId) : null;
      if (prompt?.state === "open" || prompt?.state === "updated") {
        this.promptRegistry.transition(pending.promptId, "resolved", "answered_legacy");
      }
    }
    this.broadcastToSession(sessionId, {
      type: "question_cancelled",
      sessionId,
      toolUseId: pending.toolUseId,
    });
  }

  private submitCodexAsyncAnswer(
    sessionId: string,
    text: string,
    route: "legacy" | "registry",
  ): boolean {
    try {
      this.ptyManager.sendInput(sessionId, text);
    } catch {
      return false;
    }
    this.dismissCodexAsyncQuestion(sessionId, route);
    return true;
  }

  private async handleCodexAsyncAnswer(
    sessionId: string,
    pending: PendingQuestion,
    body: { toolUseId?: unknown; answers?: unknown },
    res: ServerResponse,
  ): Promise<void> {
    if (typeof body.toolUseId !== "string" || body.toolUseId !== pending.toolUseId) {
      json(res, 400, { ok: false, reason: "tool_use_mismatch" });
      return;
    }
    const text = codexAsyncAnswerText(
      pending.questions,
      (body.answers ?? {}) as Record<string, unknown>,
    );
    if (!text) {
      json(res, 400, { ok: false, reason: "incomplete_answer" });
      return;
    }
    if (!this.submitCodexAsyncAnswer(sessionId, text, "legacy")) {
      json(res, 400, { ok: false, reason: "Failed to send answer" });
      return;
    }
    json(res, 200, { ok: true });
  }

  private answerCodexAsyncQuestion(
    sessionId: string,
    pending: PendingQuestion,
    prompt: Prompt,
    answer: PromptAnswer,
  ): PromptAdapterResult {
    const answers: Record<string, unknown> = {};
    for (const question of prompt.questions) {
      const response = answer.responses.find((item) => item.questionId === question.questionId);
      if (typeof response?.text === "string") {
        answers[question.text] = { other: response.text };
      } else if (response?.optionIds) {
        answers[question.text] = response.optionIds.map((optionId) => {
          const option = question.options.find((item) => item.optionId === optionId);
          return option?.label ?? "";
        });
      } else {
        return { ok: false, code: "unsupported_prompt_shape" };
      }
    }
    const text = codexAsyncAnswerText(pending.questions, answers);
    if (!text) return { ok: false, code: "incomplete_answer" };
    if (!this.submitCodexAsyncAnswer(sessionId, text, "registry")) {
      return { ok: false, code: "provider_error" };
    }
    return { ok: true };
  }

  async handleSendAnswer(
    sessionId: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const body = await readBody(req);
    const pending = this.pendingQuestions.get(sessionId);
    if (pending?.codexAsync) {
      await this.handleCodexAsyncAnswer(sessionId, pending, body, res);
      return;
    }
    const resolution = resolveAnswer(pending, body);
    if (!resolution.ok) {
      // Shapes this PTY path cannot answer (multi-question, an unreadable
      // multi-select picker, or an answer for a question that was never given)
      // fail closed: nothing is
      // written, and the client is told where the prompt can still be answered.
      const unanswerable =
        resolution.reason === "unsupported_prompt_shape" ||
        resolution.reason === "incomplete_answer";
      json(res, 400, {
        ok: false,
        reason: resolution.reason,
        ...(unanswerable
          ? {
              error:
                "This prompt needs an answer the app cannot give yet; answer it in the terminal",
            }
          : {}),
      });
      return;
    }
    // pending is guaranteed defined when resolution.ok is true (resolveAnswer guards it)
    const toolUseId = pending?.toolUseId ?? "";
    // A menu can close without this route answering it — Esc via /input { keys },
    // an answer typed at the host keyboard, /clear, the model giving up. Nothing
    // clears pendingQuestions in those cases (onLiveQuestionGone has no producer),
    // so the client keeps a live-looking card and these keystrokes would be typed
    // into the prompt box instead of the picker. The rendered screen is the only
    // authority on whether the picker is still up.
    const keys = await this.keysOnScreen(sessionId, resolution);
    if (!(await this.questionMenuStillOpen(sessionId))) {
      this.closeGoneQuestion(sessionId, pending?.promptId, toolUseId);
      json(res, 409, { ok: false, reason: "question_gone" });
      return;
    }
    try {
      if ("freeText" in resolution) {
        const outcome = await this.typeIntoQuestion(sessionId, toolUseId, resolution.freeText);
        if (outcome === "gone") {
          // A card that replaced ours is not ours to clear.
          if (this.pendingQuestions.get(sessionId)?.toolUseId === toolUseId) {
            this.closeGoneQuestion(sessionId, pending?.promptId, toolUseId);
          }
          json(res, 409, { ok: false, reason: "question_gone" });
          return;
        }
        if (outcome === "timeout") {
          json(res, 409, { ok: false, reason: "text_field_timeout" });
          return;
        }
      } else {
        this.ptyManager.sendKeys(sessionId, keys);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to send answer";
      json(res, 400, { ok: false, reason: message });
      return;
    }
    const normalized = this.promptRegistry.get(pending?.promptId ?? "");
    if (normalized?.state === "open" || normalized?.state === "updated") {
      this.promptRegistry.transition(normalized.promptId, "resolved", "answered_legacy");
    }
    if (pending) this.rememberAnswered(sessionId, pending.questions);
    this.pendingQuestions.delete(sessionId);
    this.broadcastToSession(sessionId, { type: "question_cancelled", sessionId, toolUseId });
    json(res, 200, { ok: true });
  }

  /**
   * Answer a normalized prompt by its opaque ids.
   *
   * Refusals are keyed by `code` — the stable machine taxonomy of the prompt
   * contract. The released legacy routes (`/answer`, `/permission/answer`) key
   * theirs by `reason` and keep doing so; a client reads whichever key belongs
   * to the route it called, and the two vocabularies are not merged.
   *
   * Status follows the same split as the legacy routes: a malformed or
   * unanswerable *request* is 400, a prompt whose *state* refuses the answer is
   * 409. A retry after PROMPT_TERMINAL_RETENTION_MS answers 404
   * `prompt_not_found`, not the recorded outcome — the record it would replay
   * is gone by then.
   */
  async handlePromptAnswer(
    sessionId: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const parsed = PromptAnswerSchema.safeParse(await readBody(req));
    if (!parsed.success) {
      json(res, 400, { ok: false, code: "invalid_prompt_answer" });
      return;
    }
    const outcome = await this.promptRegistry.answer(sessionId, parsed.data);
    if (outcome.ok) {
      json(res, 200, outcome);
      return;
    }
    json(res, promptAnswerStatus(outcome.code), outcome);
  }

  private closeGoneQuestion(sessionId: string, promptId: string | undefined, toolUseId: string) {
    const prompt = this.promptRegistry.get(promptId ?? "");
    if (prompt?.state === "open" || prompt?.state === "updated") {
      this.promptRegistry.transition(prompt.promptId, "cancelled", "provider_closed");
    }
    this.pendingQuestions.delete(sessionId);
    this.pendingQuestionKey.delete(sessionId);
    this.broadcastToSession(sessionId, { type: "question_cancelled", sessionId, toolUseId });
  }

  /**
   * Type `text` into the "Type something." field of the open question and submit
   * it. Verified on Claude Code 2.1.328: the field is live as soon as the cursor
   * is on its row, a raw CR inside a burst of text is read as part of the text,
   * and Enter on an empty field declines the question — so the cursor is moved
   * and confirmed on the rendered screen first, the text is written alone, and
   * Enter goes only once the text has painted. Nothing is typed unless the cursor
   * is on the row and the same question is still the one pending.
   */
  private async typeIntoQuestion(
    sessionId: string,
    toolUseId: string,
    { row, text }: { row: number; text: string },
  ): Promise<"ok" | "timeout" | "gone"> {
    const deadline = Date.now() + (this.deps.textFieldTimeoutMs ?? TEXT_FIELD_TIMEOUT_MS);
    const read = () => this.ptyManager.getOutputLines(sessionId, PTY_ROWS);
    const stillPending = () => this.pendingQuestions.get(sessionId)?.toolUseId === toolUseId;
    const waitFor = async (settled: (lines: string[]) => boolean) => {
      for (;;) {
        if (settled(await read())) return true;
        if (Date.now() >= deadline) return false;
        await new Promise((resolve) => setTimeout(resolve, TEXT_FIELD_POLL_MS));
      }
    };

    // From where the cursor really is: a retry after a failed attempt does not
    // start from the top again.
    const delta = row - (questionCursorRow(await read()) ?? 0);
    if (delta !== 0) this.ptyManager.sendKeys(sessionId, keysForMove(delta));
    if (!(await waitFor((lines) => questionCursorRow(lines) === row))) {
      return isQuestionMenuOnScreen(await read()) ? "timeout" : "gone";
    }
    if (!stillPending()) return "gone";

    const before = (await read()).join("\n");
    this.ptyManager.sendKeys(sessionId, text);
    let previous: string | null = null;
    const painted = await waitFor((lines) => {
      const now = lines.join("\n");
      const settled = now !== before && now === previous;
      previous = now;
      return settled;
    });
    // No Enter unless the text showed up: on an empty field it declines the question.
    if (!painted) return "timeout";
    if (!stillPending()) return "gone";
    this.ptyManager.sendKeys(sessionId, "\r");
    return "ok";
  }

  private questionMenuStillOpen(sessionId: string): Promise<boolean> {
    return this.screenShows(sessionId, isQuestionMenuOnScreen);
  }

  /**
   * The keys for a keystroke answer. "Chat about this" on a CLI that paints no
   * such row (Claude Code 2.1.345) is Esc, which declines the question and waits
   * for the user's message. Call it BEFORE questionMenuStillOpen: with no menu
   * up, Esc would interrupt the turn.
   */
  private async keysOnScreen(
    sessionId: string,
    resolution: Extract<AnswerResolution, { ok: true }>,
  ): Promise<string> {
    if (!("keys" in resolution)) return "";
    if (!("chatRow" in resolution)) return resolution.keys;
    return (await this.screenShows(sessionId, isChatRowOnScreen)) ? resolution.keys : "\x1b";
  }

  // Best-effort: a session we don't own a PTY for, or one that raced away
  // mid-read, is not ours to veto — say yes and let the write decide.
  private async screenShows(
    sessionId: string,
    check: (lines: string[]) => boolean,
  ): Promise<boolean> {
    if (!this.ptyManager.hasSession(sessionId)) return true;
    try {
      return check(await this.ptyManager.getOutputLines(sessionId, PTY_ROWS));
    } catch {
      return true;
    }
  }

  async handleUploadFile(
    sessionId: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const session = this.sessionStore.get(sessionId, this.deps.ptyAttachedIds());
    if (!session) {
      json(res, 404, { error: "Session not found" });
      return;
    }
    if (!session.projectPath) {
      json(res, 400, { error: "Session has no project path" });
      return;
    }

    let body: any;
    try {
      body = await readBody(req, MAX_UPLOAD_RECORD_BYTES);
    } catch (err) {
      const tooLarge = err instanceof BodyTooLargeError;
      json(res, tooLarge ? 413 : 400, { error: tooLarge ? "File is too large" : "Invalid JSON" });
      return;
    }
    const { filename, mimeType, dataBase64 } = body ?? {};
    if (
      typeof filename !== "string" ||
      typeof mimeType !== "string" ||
      typeof dataBase64 !== "string"
    ) {
      json(res, 400, { error: "Missing filename, mimeType, or dataBase64" });
      return;
    }

    try {
      const saved = await saveUploadFile({
        sessionId,
        projectPath: session.projectPath,
        originalName: filename,
        mimeType,
        dataBase64,
      });

      try {
        await recordUpload(this.dbPool, this.dbInstanceId, {
          id: saved.id,
          sessionId,
          filePath: saved.filePath,
          originalName: saved.originalName,
          mimeType: saved.mimeType,
          sizeBytes: saved.sizeBytes,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.log.warn(
          `[uploads] DB record failed: ${message}`,
          { event: "uploads.db_record_failed", error: message },
          "pino",
        );
      }

      json(res, 201, {
        id: saved.id,
        path: saved.filePath,
        originalName: saved.originalName,
        mimeType: saved.mimeType,
        sizeBytes: saved.sizeBytes,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Upload failed";
      json(res, 400, { error: message });
    }
  }

  /**
   * The skills and commands Claude Code would offer on `/` for this session,
   * read from disk (the CLI runs under a PTY, so there is no SDK init message
   * to ask). Claude Code only for now; other providers answer 501.
   */
  async handleGetSkills(sessionId: string, res: ServerResponse): Promise<void> {
    const session = this.sessionStore.get(sessionId, this.deps.ptyAttachedIds());
    if (!session) {
      json(res, 404, { error: "Session not found" });
      return;
    }
    if ((session.provider ?? CLAUDE_CODE_PROVIDER) !== CLAUDE_CODE_PROVIDER) {
      json(res, 501, {
        error: `Listing skills of a ${session.provider} session is not supported`,
        code: "UNSUPPORTED_PROVIDER",
      });
      return;
    }
    json(res, 200, {
      skills: listClaudeSkills({ home: homedir(), projectPath: session.projectPath }),
    });
  }

  /** The session's cwd, or null after answering why it has none. */
  private sessionCwdOrReply(sessionId: string, res: ServerResponse): string | null {
    const session = this.sessionStore.get(sessionId, this.deps.ptyAttachedIds());
    if (!session) {
      json(res, 404, { error: "Session not found" });
      return null;
    }
    if (!this.browseRoot) {
      json(res, 403, {
        error: "File browsing not configured. Set browseRoot on the server.",
        code: "BROWSE_ROOT_NOT_SET",
      });
      return null;
    }
    if (!session.projectPath) {
      json(res, 404, { error: "Session has no working directory", code: "NO_SESSION_CWD" });
      return null;
    }
    return session.projectPath;
  }

  async handleListSessionFiles(sessionId: string, url: URL, res: ServerResponse): Promise<void> {
    const cwd = this.sessionCwdOrReply(sessionId, res);
    if (cwd === null || this.browseRoot === null) return;
    const limit = parseLimit(url.searchParams.get("limit"), 500, 1000);
    if (limit === null) {
      json(res, 400, { error: "limit must be an integer from 1 to 1000" });
      return;
    }
    const dir = url.searchParams.get("dir") ?? "";
    try {
      const abs = await resolveSessionDir(
        this.browseRoot,
        cwd,
        dir,
        this.deps.browseUnrestricted(),
      );
      json(res, 200, { path: dir, ...(await listSessionDir(abs, limit)) });
    } catch (err) {
      if (err instanceof BrowsePathNotFoundError) {
        json(res, 404, { error: err.message, code: "PATH_NOT_FOUND" });
        return;
      }
      json(res, 400, {
        error: err instanceof OutsideBrowseRootError ? err.message : "Listing failed",
      });
    }
  }

  async handleSearchSessionFiles(sessionId: string, url: URL, res: ServerResponse): Promise<void> {
    const cwd = this.sessionCwdOrReply(sessionId, res);
    if (cwd === null || this.browseRoot === null) return;
    const q = url.searchParams.get("q") ?? "";
    if (q.length < 1 || q.length > MAX_FILE_SEARCH_QUERY) {
      json(res, 400, { error: `q must be 1 to ${MAX_FILE_SEARCH_QUERY} characters` });
      return;
    }
    const limit = parseLimit(url.searchParams.get("limit"), 50, 200);
    if (limit === null) {
      json(res, 400, { error: "limit must be an integer from 1 to 200" });
      return;
    }
    try {
      const abs = await resolveSessionDir(this.browseRoot, cwd, "", this.deps.browseUnrestricted());
      json(res, 200, await searchSessionFiles(abs, q, { limit, budgetMs: FILE_SEARCH_BUDGET_MS }));
    } catch (err) {
      json(res, 400, {
        error: err instanceof OutsideBrowseRootError ? err.message : "Search failed",
      });
    }
  }

  async handleGetOutput(sessionId: string, res: ServerResponse, lines?: string): Promise<void> {
    // `?lines=N` answers the rendered screen's last N rows (the headless grid, so
    // cursor-move repaints read as lines); without it, the raw ring buffer as before.
    if (lines !== undefined) {
      const n = /^\d+$/.test(lines) ? Number(lines) : Number.NaN;
      if (!Number.isInteger(n) || n < 1 || n > MAX_OUTPUT_LINES) {
        json(res, 400, { error: `lines must be an integer from 1 to ${MAX_OUTPUT_LINES}` });
        return;
      }
      try {
        json(res, 200, { lines: await this.ptyManager.getOutputLines(sessionId, n) });
      } catch {
        json(res, 200, { lines: [] });
      }
      return;
    }
    // Return PTY ring buffer if a PTY is attached; otherwise return empty
    // so clients render "no buffered output" instead of an error.
    try {
      const output = this.ptyManager.getOutput(sessionId);
      json(res, 200, { output });
    } catch {
      json(res, 200, { output: "" });
    }
  }

  private runStateDeps(): RunStateDeps {
    return {
      sessionStore: this.sessionStore,
      agentRuns: this.deps.agentRuns(),
      agentClient: this.agentClient,
      getView: (id) => this.sessionStore.get(id, this.deps.ptyAttachedIds()),
      wsHub: this.wsHub,
      pendingPermission: this.pendingPermission,
      pendingPermissionKey: this.pendingPermissionKey,
      promptRegistry: this.promptRegistry,
    };
  }

  /**
   * Boot, multi-agent mode: the sessions runtime.db still has open go back in
   * the store at once; their runs are read again in the background.
   */
  recoverAgentRuns(): void {
    const agentRuns = this.deps.agentRuns();
    if (!this.agentConfig.enabled || !agentRuns) return;
    agentRuns.expireRequests();
    const ids = registerOpenRuns({
      sessionStore: this.sessionStore,
      agentRuns,
      dedupeCapacity: this.agentConfig.dedupe.perSessionCapacity,
    });
    void refreshOpenRuns(ids, this.runStateDeps());
  }

  async handleGetRun(sessionId: string, res: ServerResponse): Promise<void> {
    const result = await handleGetRun(sessionId, this.runStateDeps());
    json(res, result.status, result.body);
  }

  async handleGetRunAttempt(
    sessionId: string,
    step: string,
    attempt: string,
    res: ServerResponse,
  ): Promise<void> {
    const result = await handleGetAttempt(sessionId, step, attempt, this.runStateDeps());
    json(res, result.status, result.body);
  }

  async handleCancel(sessionId: string, res: ServerResponse): Promise<void> {
    // A multi-agent session stops its run and stays open; /stop ends it.
    if (this.agentClient && this.sessionStore.getManaged(sessionId)?.currentTurnId !== undefined) {
      const result = await handleStopAgentRun(sessionId, {
        sessionStore: this.sessionStore,
        getView: (id) => this.sessionStore.get(id, this.deps.ptyAttachedIds()),
        agentClient: this.agentClient,
        closeGate: (turnId) => {
          if (this.pendingPermission.get(sessionId)?.agentTurnId !== turnId) return;
          closeSignoffGate(
            {
              promptRegistry: this.promptRegistry,
              pendingPermission: this.pendingPermission,
              pendingPermissionKey: this.pendingPermissionKey,
              wsHub: this.wsHub,
            },
            sessionId,
            "cancelled",
            "run_stopped",
          );
        },
        recordEnding: (id, turnId, ending) => {
          try {
            this.deps.agentRuns()?.recordEnding(id, turnId, ending);
          } catch (err) {
            this.log.warn("could not record the run's ending", { sessionId: id, turnId, err });
          }
        },
        broadcast: (msg) => this.wsHub.broadcast(msg),
      });
      json(res, result.status, result.body);
      return;
    }
    this.discoveryCache = null;
    try {
      this.ptyManager.cancel(sessionId);
      json(res, 200, { ok: true });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to cancel";
      json(res, 400, { error: message });
    }
  }

  /** Force-kill: SIGKILL instead of /stop's graceful SIGINT. */
  async handleKillSession(
    sessionId: string,
    res: ServerResponse,
    opts: { delete?: boolean } = {},
  ): Promise<void> {
    await this.handleStopSession(sessionId, res, { signal: "SIGKILL", delete: opts.delete });
  }

  /**
   * Hand off to Terminal: stop the streamer's copy of a live session, then
   * resume the same conversation with the agent's own CLI in a window of the
   * `threadbase` tmux session on this host. Everything up to putOnHold is
   * synchronous, so a double tap's second request finds the session gone.
   */
  async handleHandoffSession(
    sessionId: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const body = HandoffSessionSchema.safeParse(await readBody(req));
    if (!body.success) {
      json(res, 400, { error: "Invalid handoff body", code: "INVALID_BODY" });
      return;
    }
    const config = readHandoffConfig();
    if (!config) {
      json(res, 409, {
        error: "Hand off to Terminal is not set up on this computer",
        code: "HANDOFF_NOT_CONFIGURED",
      });
      return;
    }
    const session = this.ptyManager.getSession(sessionId);
    if (!session) {
      json(res, 404, { error: "Session not found" });
      return;
    }
    if (session.status === "idle") {
      json(res, 409, { error: "Session is not running here", code: "NOT_LIVE" });
      return;
    }
    const provider = coerceProviderForRunner(session.provider);
    const resolved = this.shouldForgetEmptySession(session)
      ? null
      : (this.deps.resolveResumeId(sessionId) ??
        (provider === CODEX_CLI_PROVIDER ? null : sessionId));
    // A fresh Cursor session runs under a chat id Cursor minted itself until the
    // transcript watcher binds it, so its session id counts only once the cache
    // knows it (a resumed historical chat).
    const resumeId =
      provider === CURSOR_PROVIDER &&
      resolved === sessionId &&
      !this.cache?.hasConversation(sessionId)
        ? null
        : resolved;
    if (!resumeId) {
      json(res, 409, { error: "Nothing to resume yet", code: "NOTHING_TO_RESUME" });
      return;
    }
    const pid = this.ptyManager.getPid(sessionId);
    if (pid == null) {
      json(res, 409, { error: "Session has no process id", code: "NO_PID" });
      return;
    }
    const exe = locateProviderExe(provider);
    if (!exe) {
      json(res, 409, { error: "Agent CLI not found on this computer", code: "AGENT_NOT_FOUND" });
      return;
    }
    // The config only proves the file exists; a tmux that cannot run would be
    // found after the agent is already stopped.
    const { tmuxPath } = config;
    if (tmuxPath && !(await probeTmux(tmuxPath))) {
      json(res, 409, { error: "tmux cannot run on this computer", code: "TMUX_UNAVAILABLE" });
      return;
    }
    // No tmux: the terminal app is the only place the agent can run.
    const direct = tmuxPath ? null : installedTerminal(config.terminal);
    if (!tmuxPath && (!direct || config.terminal === "none")) {
      json(res, 409, {
        error: "No tmux, and the configured terminal app is not installed",
        code: "TERMINAL_UNAVAILABLE",
      });
      return;
    }
    const argv = [exe, ...handoffArgv(session, resumeId, this.claudeFlags)];
    if (process.platform === "win32" && cmdShimUnsafe(argv)) {
      json(res, 409, {
        error: "An argument holds a character the agent's .cmd launcher would misread",
        code: "HANDOFF_UNSAFE_ARGS",
      });
      return;
    }
    const cwd = session.projectPath;
    const window = `${basename(cwd)}-${sessionId.slice(0, 6)}`;

    this.ptyManager.putOnHold(sessionId, "SIGINT", "handoff");
    this.discoveryCache = null;

    // Windows has no SIGINT for a ConPTY child (node-pty throws and putOnHold swallows it), so
    // the grace period would only be a dead 5 s wait (real Windows run, 2026-12-05).
    const graceMs = process.platform === "win32" ? 0 : HANDOFF_TIMING.graceMs;
    if (!(await waitForProcessExit(pid, graceMs))) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // exited between the check and the kill
      }
      if (!(await waitForProcessExit(pid, HANDOFF_TIMING.killMs))) {
        this.log.warn("handoff: process survived SIGKILL; not starting a second agent", {
          event: "handoff.kill_timeout",
          sessionId,
          pid,
        });
        json(res, 409, {
          error: "The session did not stop, so it was not moved",
          code: "HANDOFF_KILL_TIMEOUT",
          pid,
        });
        return;
      }
    }

    try {
      if (tmuxPath) {
        await openTmuxWindow(tmuxPath, {
          name: window,
          cwd,
          argv,
          env: buildSpawnEnv(),
          settleMs: HANDOFF_TIMING.settleMs,
        });
      } else if (config.terminal !== "none") {
        await launchAgentInTerminal(config.terminal, {
          cwd,
          argv,
          settleMs: HANDOFF_TIMING.settleMs,
        });
      }
    } catch (err) {
      this.log.warn("handoff: launch failed", {
        event: "handoff.launch_failed",
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      json(res, 500, {
        error: tmuxPath
          ? "Stopped here, but tmux did not start; resume it from the app"
          : "Stopped here, but the terminal did not start; resume it from the app",
        code: "HANDOFF_LAUNCH_FAILED",
      });
      return;
    }
    // Again: a discovery during the stop wait cached a list without the tmux agent.
    this.discoveryCache = null;
    this.log.info(
      `[handoff] session ${sessionId.slice(0, 8)} moved to ${tmuxPath ? `tmux window ${window}` : "a terminal window"}`,
      { event: "session.handoff", sessionId },
    );
    if (!tmuxPath) {
      // The terminal was the launch itself, so there is no tmux session to name.
      json(res, 200, { status: "handed_off", terminalOpened: true });
      return;
    }
    let terminalOpened: boolean | undefined;
    if (body.data.openTerminal) {
      terminalOpened = false;
      if (config.terminal !== "none" && installedTerminal(config.terminal)) {
        try {
          // An attached client already shows the new window: new-window makes it current.
          if (!(await tmuxHasClient(tmuxPath))) {
            await launchTerminal(config.terminal, tmuxPath);
          }
          terminalOpened = true;
        } catch (err) {
          // The tmux window is live either way; the app says the terminal didn't open.
          this.log.warn("handoff: terminal launch failed", {
            event: "handoff.terminal_failed",
            sessionId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
    json(res, 200, {
      status: "handed_off",
      tmuxSession: HANDOFF_TMUX_SESSION,
      window,
      attachCommand: HANDOFF_ATTACH_COMMAND,
      terminalOpened,
    });
  }

  async handleStopSession(
    sessionId: string,
    res: ServerResponse,
    opts: {
      signal?: NodeJS.Signals;
      when?: "now" | "idle";
      ignoreWatchers?: boolean;
      delete?: boolean;
    } = {},
  ): Promise<void> {
    if (opts.when === "idle") {
      this.handleStopSessionWhenIdle(
        sessionId,
        res,
        opts.ignoreWatchers ?? false,
        opts.delete ?? false,
      );
      return;
    }
    const deleteAfter = opts.delete ?? false;
    if (this.agentClient && this.sessionStore.getManaged(sessionId)?.currentTurnId !== undefined) {
      const result = await handleEndAgentSession(sessionId, {
        sessionStore: this.sessionStore,
        agentClient: this.agentClient,
        agentRuns: this.deps.agentRuns(),
      });
      if (result.body.event === "stopped") {
        bestEffort(sessionId, "session_stopped", () =>
          this.promptRegistry.invalidateSession(sessionId, "session_stopped", "cancelled"),
        );
      }
      if (result.status === 200 && deleteAfter) this.softDeleteConversation(sessionId);
      json(res, result.status, result.body);
      const session = this.sessionStore.get(sessionId, this.deps.ptyAttachedIds());
      if (result.body.event === "stopped" && session) {
        this.wsHub.broadcast({ type: "session_update", session });
      }
      return;
    }
    const signal = opts.signal ?? "SIGINT";
    const STOP_TIMEOUT_MS = 5000;

    const session = this.ptyManager.getSession(sessionId);
    if (!session) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Session not found" }));
      return;
    }

    // The pty-host's own log only knows a stop was asked for; this is where the
    // state the stop landed on (a running turn, an empty session) is on record.
    this.log.info(`[stop] ${sessionId} (${session.status})`, {
      event: "session.stop_request",
      sessionId,
      signal,
      status: session.status,
      promptCount: session.promptCount,
    });

    // Capture before putOnHold: the runner deletes the live session on hold,
    // and onStatusChange then writes selfPtyEndedAt / a registry idle row that
    // forgetSession has to clear afterwards.
    const shouldForget = this.shouldForgetEmptySession(session);

    if (session.status === "idle") {
      if (shouldForget) this.forgetEmptyStoppedSession(sessionId);
      if (deleteAfter) this.softDeleteConversation(sessionId);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "already_idle", sessionId }));
      return;
    }

    res.writeHead(200, {
      "Content-Type": "application/x-ndjson",
      "Transfer-Encoding": "chunked",
      "Cache-Control": "no-cache",
      "X-Accel-Buffering": "no",
    });
    res.write(`${JSON.stringify({ event: "stopping", sessionId })}\n`);

    const idlePromise = new Promise<"idle">((resolve) => {
      const handler = (status: string) => {
        if (status === "idle") {
          this.sessionStatusBus.off(`status:${sessionId}`, handler);
          resolve("idle");
        }
      };
      this.sessionStatusBus.on(`status:${sessionId}`, handler);
    });

    const timeoutPromise = new Promise<"timeout">((resolve) =>
      setTimeout(() => resolve("timeout"), STOP_TIMEOUT_MS),
    );

    this.ptyManager.putOnHold(sessionId, signal, signal === "SIGKILL" ? "kill-api" : "stop-api");
    this.discoveryCache = null;

    const outcome = await Promise.race([idlePromise, timeoutPromise]);

    if (shouldForget) this.forgetEmptyStoppedSession(sessionId);
    if (deleteAfter) this.softDeleteConversation(sessionId);

    if (outcome === "idle") {
      res.write(`${JSON.stringify({ event: "stopped", sessionId })}\n`);
    } else {
      res.write(`${JSON.stringify({ event: "timeout", sessionId })}\n`);
      this.log.warn(
        `[stop] session ${sessionId.slice(0, 8)} did not idle within ${STOP_TIMEOUT_MS}ms`,
      );
    }

    res.end();
  }

  /**
   * An unused start: the user never submitted a prompt, and the conversation
   * cache has no row for this id (empty Codex/Claude often never write a JSONL).
   * `conversationId === sessionId` is not evidence of history — only the cache
   * is. promptCount > 0 or a cache hit keeps today's hold path.
   */
  private shouldForgetEmptySession(session: ManagedSession): boolean {
    // Copilot has raw terminal input but no scanner evidence. Zero counted
    // composer submissions cannot establish that its native session is empty.
    if (session.provider === COPILOT_PROVIDER) return false;
    const stored = this.sessionStore.getManaged(session.id);
    const promptCount = Math.max(session.promptCount, stored?.promptCount ?? 0);
    if (promptCount > 0) return false;
    return !this.hasCachedConversationFor(session, stored);
  }

  private hasCachedConversationFor(
    session: ManagedSession,
    stored: ManagedSession | null,
  ): boolean {
    const cache = this.cache;
    if (!cache) return false;
    const ids = new Set<string>([session.id]);
    if (session.boundConversationId) ids.add(session.boundConversationId);
    if (session.resumedFromConversationId) ids.add(session.resumedFromConversationId);
    if (stored?.boundConversationId) ids.add(stored.boundConversationId);
    if (stored?.resumedFromConversationId) ids.add(stored.resumedFromConversationId);
    for (const id of ids) {
      if (cache.hasConversation(id)) return true;
    }
    return false;
  }

  /**
   * `when=idle`: hold now if the session is already settled, otherwise arm the
   * existing kill-on-idle latch (`armHoldWhenIdle`, the same one mobile's
   * `hold_session {when: "waiting_input"}` uses) to fire on the next natural
   * idle transition. Unlike `when=now`, this checks watchers UP FRONT and
   * reports the count rather than silently no-op'ing later — `ignoreWatchers`
   * skips that check (and the latch's own fire-time check) entirely.
   */
  private handleStopSessionWhenIdle(
    sessionId: string,
    res: ServerResponse,
    ignoreWatchers: boolean,
    deleteAfter: boolean,
  ): void {
    if (!ignoreWatchers) {
      const watcherCount = this.sessionSubscribers.get(sessionId)?.size ?? 0;
      if (watcherCount > 0) {
        json(res, 200, { status: "watchers_present", watcherCount, sessionId });
        return;
      }
    }
    // The delete itself happens in server.ts once the latch actually fires
    // (immediately, for "held", or later for "armed") — never here, since an
    // "armed" result hasn't killed anything yet.
    const result = this.deps.armHoldWhenIdle(sessionId, { ignoreWatchers, deleteAfter });
    if (result === "no_session") {
      json(res, 404, { error: "Session not found" });
      return;
    }
    json(res, 200, { status: result === "held" ? "killed" : "armed", sessionId });
  }

  private forgetEmptyStoppedSession(sessionId: string): void {
    this.log.info(`[stop] forgetting empty session ${sessionId.slice(0, 8)}`, {
      event: "session.forget_empty",
      sessionId,
    });
    this.deps.forgetSession(sessionId);
    this.wsHub.broadcast({
      type: "session_list",
      sessions: this.sessionStore.list(this.deps.ptyAttachedIds()),
    });
  }

  /**
   * Same empty-unused check stop uses (promptCount === 0 and no cache row,
   * including boundConversationId / resumedFromConversationId). Safe after
   * putOnHold: the runner may already have dropped the live session.
   */
  forgetIfEmptyUnused(sessionId: string): void {
    const live = this.ptyManager.getSession(sessionId);
    const stored = this.sessionStore.getManaged(sessionId);
    const session = live ?? stored;
    if (!session) return;
    if (!this.shouldForgetEmptySession(session)) return;
    this.forgetEmptyStoppedSession(sessionId);
  }

  /**
   * Soft-deletes the cached conversation(s) this session maps to — the
   * session id itself, plus any bound/resumed-from alias `hasCachedConversationFor`
   * already knows how to chase (a Codex placeholder id vs. its real rollout
   * id, etc.). Reads from `sessionStore`, not `ptyManager`, so it's safe to
   * call after `putOnHold` has already dropped the live session.
   */
  softDeleteConversation(sessionId: string): void {
    // A multi-agent transcript has no cache row to mark.
    this.deps.conversationWriter?.softDelete(sessionId);
    const cache = this.cache;
    if (!cache) return;
    const stored = this.sessionStore.getManaged(sessionId);
    const ids = new Set<string>([sessionId]);
    if (stored?.boundConversationId) ids.add(stored.boundConversationId);
    if (stored?.resumedFromConversationId) ids.add(stored.resumedFromConversationId);
    for (const id of ids) {
      if (cache.hasConversation(id)) cache.softDeleteConversation(id);
    }
  }

  /**
   * Find the process outside this streamer that owns a conversation. Shared by
   * terminate and adopt, so both act on the same pid by the same rules.
   *
   * Discovery is refreshed HERE rather than trusted from an earlier listing:
   * pids are reused, and killing a stale one would stop an unrelated process,
   * which is the one mistake these paths must never make.
   *
   * Adopt has one extra requirement — it must respawn the conversation once
   * the owner is gone — so for adopt this also resolves the working directory
   * and refuses, before anything is killed, when the conversation could not be
   * put back. Terminate restores nothing and skips those checks.
   */
  private async resolveExternalOwner(
    sessionId: string,
    action: ExternalAction,
  ): Promise<OwnerResolution> {
    const scan = ++this.lastScan;
    this.applyScan(scan, await this.discoverExternalProcesses());
    this.discoveryCache = null;

    const discSession = this.sessionStore.get(sessionId, this.deps.ptyAttachedIds());
    // Owned here under any id — including a Codex session's bound rollout id,
    // whose process the rollout probe below would otherwise find and kill.
    const ownedHere =
      discSession?.ptyAttached === true ||
      (discSession == null && this.sessionStore.ownsConversation(sessionId));
    if (!discSession || ownedHere) {
      // A Codex collision usually has no discovered row: discovery matches on
      // argv, and a Codex process need not carry its rollout uuid there. The
      // open file handle on the rollout is the signal that does see it, so
      // fall back to that before refusing.
      return this.resolveCodexRolloutOwner(sessionId, action, ownedHere);
    }

    const { branch } = discSession;
    let { projectPath, projectName } = discSession;
    const convId = discSession.id;

    if (discSession.pid == null) {
      return refuse(400, {
        error: "Session has no known PID",
        // Adopt's body predates error codes and is left exactly as it was.
        ...(action === "terminate" && { code: "TERMINATE_NO_PID" }),
      });
    }

    const owner: ExternalOwner = {
      spawnId: convId,
      pid: discSession.pid,
      provider: discSession.provider,
      projectPath,
      projectName,
      branch,
      // No `resumeId` — a discovered Codex process states its rollout id in
      // argv (`codex resume <uuid>`), so the conversation id already IS the
      // provider-side id, which is the case that field exists to cover.
    };
    if (action === "terminate") return { ok: true, owner };

    // Windows exposes no process CWD (neither CIM nor wmic carries it), so
    // discovery reports an empty projectPath rather than fabricating one. Fall
    // back to the conversation's own JSONL — the same authoritative source
    // handleResume uses, since it is the file Claude looks up by filename when
    // processing --resume. Every session reaching adopt has a conversation id
    // (SessionStore drops discovered processes without one), so this resolves
    // in the normal case on every platform.
    if (!projectPath) {
      const jsonlPath = this.deps.findJsonlPath(convId);
      const jsonlCwd = jsonlPath ? await this.deps.readCwdFromJsonl(jsonlPath) : null;
      if (jsonlCwd) {
        projectPath = jsonlCwd;
        projectName = projectName || basename(jsonlCwd);
      }
    }

    // Refuse BEFORE killing anything if we could not resolve where the process
    // is running. Adopt is destructive-then-restorative, so every reason it
    // cannot restore has to be checked first: spawning the replacement with an
    // empty cwd fails outright, and killing first then discovering this would
    // destroy the user's session with nothing to put back in its place.
    if (!projectPath) {
      this.log.warn("adopt: refusing, working directory unknown", {
        event: "adopt.no_project_path",
        sessionId,
        pid: discSession.pid,
      });
      return refuse(400, {
        error:
          "Cannot take over this session: its working directory could not be determined on this platform",
        code: "ADOPT_NO_PROJECT_PATH",
      });
    }

    // Same reasoning one step further: a conversation whose project directory
    // was deleted (or whose worktree was removed) cannot be respawned there, so
    // refuse while the external session is still alive rather than killing it
    // and failing on spawn.
    const availability = classifyResumability(projectPath);
    if (!availability.resumable) {
      this.log.warn("adopt: refusing, project directory no longer exists", {
        event: "adopt.project_path_missing",
        sessionId,
        pid: discSession.pid,
        projectPath,
        reason: availability.unavailable_reason,
      });
      return refuse(400, {
        error: "Cannot take over this session: its project directory no longer exists",
        code: "ADOPT_PROJECT_PATH_MISSING",
        reason: availability.unavailable_reason,
      });
    }

    return { ok: true, owner: { ...owner, projectPath, projectName } };
  }

  /**
   * Find the standalone Codex TUI that holds a conversation's rollout open.
   *
   * The owner is re-probed HERE rather than trusted from the 409 that offered
   * the action: that pid was observed when resume was refused, possibly minutes
   * earlier, and pids are reused.
   *
   * Only a standalone `codex` TUI is eligible. A desktop / VS Code
   * `codex app-server` hosts unrelated conversations in the same process, and
   * an unidentified owner offers nothing to prove it does not — both refuse,
   * and forking stays the recovery path for them. That holds for terminate as
   * much as for adopt: either one would stop every conversation in the server.
   */
  private async resolveCodexRolloutOwner(
    sessionId: string,
    action: ExternalAction,
    ownedHere: boolean,
  ): Promise<OwnerResolution> {
    if (ownedHere) {
      // Terminate is the one caller with somewhere better to send the client:
      // a session this streamer runs is stopped through its own PTY.
      if (action === "terminate") {
        return refuse(409, {
          error: "This session is managed by the streamer; stop it with /stop or /kill",
          code: "TERMINATE_MANAGED_SESSION",
        });
      }
      return refuse(404, { error: "Discovered session not found" });
    }

    const target = await this.deps.resolveConversationTarget(sessionId);
    if (!target.ok || target.provider !== CODEX_CLI_PROVIDER || !target.historyPath) {
      return refuse(404, { error: "Discovered session not found" });
    }

    if (action === "adopt") {
      const availability = classifyResumability(target.projectPath);
      if (!availability.resumable) {
        return refuse(400, {
          error: "Cannot take over this session: its project directory no longer exists",
          code: "ADOPT_PROJECT_PATH_MISSING",
          reason: availability.unavailable_reason,
        });
      }
    }

    const owner = await findRolloutOwner(target.historyPath);
    if (!owner) {
      // Nobody holds it now — the collision that prompted this has cleared, so
      // there is nothing to take over and a plain resume will succeed.
      return refuse(409, {
        error:
          action === "adopt"
            ? "Nothing is holding this conversation now; resume it instead"
            : "Nothing is holding this conversation now; there is nothing to terminate",
        code: action === "adopt" ? "ADOPT_NO_OWNER" : "TERMINATE_NO_OWNER",
      });
    }
    if (owner.source !== "terminal") {
      this.log.warn(`[${action}] refusing to stop ${owner.command} (pid ${owner.pid})`, {
        event: `${action}.owner_not_terminal`,
        sessionId,
        ownerPid: owner.pid,
        ownerCommand: owner.command,
      });
      return refuse(409, {
        error:
          "This conversation is held by a process that may host other conversations; forking is the safe option",
        code: action === "adopt" ? "ADOPT_OWNER_NOT_TERMINAL" : "TERMINATE_OWNER_NOT_TERMINAL",
        ownerCommand: owner.command,
      });
    }

    return {
      ok: true,
      owner: {
        spawnId: sessionId,
        pid: owner.pid,
        provider: CODEX_CLI_PROVIDER,
        projectPath: target.projectPath,
        projectName: target.conv?.projectName,
        // `codex resume` takes the rollout id, which is not necessarily the id
        // the client navigated to (that may be a local placeholder).
        resumeId: target.historyId,
      },
    };
  }

  /**
   * Stop an external owner and prove it is gone: SIGTERM, then poll until the
   * pid disappears or `ADOPT_KILL_TIMEOUT_MS` elapses.
   *
   * The proof is what adopt depends on. SIGTERM is asynchronous, and spawning
   * a resume before the old process has actually exited leaves two agents
   * appending to one transcript — the interleaved state this codebase has no
   * way to repair. Returns false when the process outlived the wait.
   */
  private async terminateExternalOwner(
    sessionId: string,
    pid: number,
    action: ExternalAction,
  ): Promise<boolean> {
    this.ptyManager.killPid(pid);
    const exited = await waitForProcessExit(pid, ADOPT_KILL_TIMEOUT_MS);
    if (!exited) {
      this.log.warn(
        action === "adopt"
          ? "adopt: external process did not exit; refusing to double-write"
          : "terminate: external process did not exit",
        { event: `${action}.kill_timeout`, sessionId, pid },
      );
    }
    return exited;
  }

  /**
   * Stop an agent running outside this streamer — one started in a terminal —
   * without taking its conversation over. The transcript is left as it is, so
   * the conversation can still be resumed later from here or anywhere else.
   */
  async handleTerminate(sessionId: string, res: ServerResponse): Promise<void> {
    const resolved = await this.resolveExternalOwner(sessionId, "terminate");
    if (!resolved.ok) {
      json(res, resolved.status, resolved.body);
      return;
    }
    const { pid } = resolved.owner;

    this.log.info(`[terminate] stopping external session pid ${pid}`, {
      event: "session.external_terminate",
      sessionId,
      pid,
    });

    if (!(await this.terminateExternalOwner(sessionId, pid, "terminate"))) {
      json(res, 409, {
        error: "The process did not exit after SIGTERM",
        code: "TERMINATE_KILL_TIMEOUT",
        pid,
      });
      return;
    }

    // Drop the row now rather than waiting for the next discovery pass, so
    // every client's list loses the session as soon as it is gone. Recorded,
    // so a scan that began while the process was alive cannot undo it.
    this.droppedPids.set(pid, this.lastScan);
    this.changeDiscovered(() => this.sessionStore.dropDiscovered(pid));
    this.discoveryCache = null;
    this.wsHub.broadcast({
      type: "session_list",
      sessions: this.sessionStore.list(this.deps.ptyAttachedIds()),
    });

    json(res, 200, { status: "terminated", sessionId, pid });
  }

  /**
   * Take over a conversation from the process that owns it: terminate that
   * process exactly as `handleTerminate` does, then respawn the conversation
   * under this streamer.
   */
  async handleAdopt(sessionId: string, res: ServerResponse): Promise<void> {
    const result = await this.adoptExternal(sessionId);
    if (!result.ok) {
      json(res, result.status, result.body);
      return;
    }
    json(res, 201, { sessionId: result.sessionId });
  }

  /** Adopt without an HTTP response: shared by `/adopt` and the deferred job. */
  private async adoptExternal(
    sessionId: string,
    deferred?: { pid: number; signal: AbortSignal },
  ): Promise<
    { ok: true; sessionId: string } | { ok: false; status: number; body: Record<string, unknown> }
  > {
    const resolved = await this.resolveExternalOwner(sessionId, "adopt");
    if (!resolved.ok) return resolved;
    const { owner } = resolved;

    // A deferred job re-checks at fire time what it checked when scheduled:
    // the owner is still the pid that asked, and the server is not closing
    // (a kill after shutdown began could not be followed by a respawn).
    if (deferred && owner.pid !== deferred.pid) {
      return { ok: false, status: 400, body: { code: "HANDOFF_SESSION_MISMATCH" } };
    }
    if (deferred?.signal.aborted) {
      return { ok: false, status: 503, body: { code: "aborted" } };
    }
    // Make before break: the terminal cannot be brought back once killed, so
    // what would fail the respawn is checked while it is still running.
    const provider = owner.provider ?? CLAUDE_CODE_PROVIDER;
    if (locateProviderExe(provider) === null) {
      return {
        ok: false,
        status: 503,
        body: {
          error: `The ${provider} CLI was not found on this server; not stopping the session`,
          code: "PROVIDER_NOT_INSTALLED",
        },
      };
    }

    if (owner.resumeId != null) {
      this.log.info(`[adopt] taking over codex rollout from pid ${owner.pid}`, {
        event: "session.codex_takeover",
        sessionId,
        historyId: owner.resumeId,
        ownerPid: owner.pid,
      });
    }

    // A process that outlives the grace period aborts the takeover rather than
    // knowingly starting a second agent on the same transcript.
    if (!(await this.terminateExternalOwner(sessionId, owner.pid, "adopt"))) {
      return {
        ok: false,
        status: 409,
        body: {
          error:
            "The existing process did not exit; not starting a second agent on this conversation",
          code: "ADOPT_KILL_TIMEOUT",
          pid: owner.pid,
        },
      };
    }

    // The provider has to be carried: `LiveSessionManager.start` defaults to
    // Claude when it is absent, so adopting a Codex session used to respawn it
    // as Claude against a Codex rollout id.
    const startOptions = {
      provider: owner.provider,
      projectPath: owner.projectPath,
      projectName: owner.projectName,
      branch: owner.branch,
      ...(owner.resumeId != null && { resumeId: owner.resumeId }),
      claudeFlags: this.claudeFlags,
      claudeExtraArgs: this.claudeExtraArgs,
      ...(owner.provider !== COPILOT_PROVIDER &&
        owner.provider !== GROK_BUILD_PROVIDER &&
        this.deps.spawnFlagOverrides()),
    };
    // The owner is already gone, so a transient spawn error (EMFILE, EAGAIN)
    // gets one retry before the conversation is left for a manual resume.
    const session = await this.ptyManager
      .start(owner.spawnId, startOptions)
      .catch(async (err: unknown) => {
        this.log.warn("adopt: respawn failed after the kill; retrying once", {
          event: "adopt.respawn_retry",
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
        await new Promise((r) => setTimeout(r, ADOPT_RESPAWN_RETRY_MS));
        return this.ptyManager.start(owner.spawnId, startOptions);
      });

    this.sessionStore.addManaged(session);
    this.registryBoot.recordSessionSpawn(session);
    void this.sessionWatchers.watchConversationFile(session.id);
    if (owner.provider === GROK_BUILD_PROVIDER) {
      this.sessionWatchers.watchForGrokTranscript(session.id, owner.projectPath);
    }

    this.wsHub.broadcast({
      type: "session_list",
      sessions: this.sessionStore.list(this.deps.ptyAttachedIds()),
    });

    return { ok: true, sessionId: session.id };
  }

  /**
   * Take over a terminal Claude session after its current turn ends, for the
   * MCP `handoff_to_threadbase` tool. Answers 202 at once, so a session that
   * asked for its own takeover can tell the user before its process is killed.
   * `acceptIdle` is for a request from outside the session, which may already
   * be idle (see `waitForTurnEnd`).
   *
   * Every refusal is checked before scheduling and carries a `code`, so the
   * caller can tell a refusal from an older streamer without this route (a
   * bare 404).
   */
  async handleAdoptAfterTurn(
    sessionId: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const body = await readBody(req).catch(() => null);
    const pid = body?.pid;
    if (!Number.isInteger(pid) || pid <= 0) {
      json(res, 400, { error: "pid must be a positive integer", code: "HANDOFF_INVALID_PID" });
      return;
    }
    const acceptIdle = body.acceptIdle ?? false;
    if (typeof acceptIdle !== "boolean") {
      json(res, 400, {
        error: "acceptIdle must be a boolean",
        code: "HANDOFF_INVALID_ACCEPT_IDLE",
      });
      return;
    }

    const pending = this.deferredAdopts.get(sessionId);
    if (pending) {
      json(res, 202, { scheduled: true, sessionId, ceilingMs: HANDOFF_CEILING_MS });
      return;
    }

    // The pid must be the one whose own registry entry names this session, so
    // a request cannot schedule the takeover of another conversation.
    const entry = await readClaudeSessionRegistry(pid);
    if (!entry || entry.sessionId !== sessionId) {
      json(res, 400, {
        error: "That process does not own this session",
        code: "HANDOFF_SESSION_MISMATCH",
      });
      return;
    }
    if (entry.status === undefined) {
      json(res, 409, {
        error: "This Claude Code version does not report turn state; cannot wait for the turn",
        code: "HANDOFF_NO_TURN_STATE",
      });
      return;
    }
    if (this.sessionStore.ownsConversation(sessionId)) {
      json(res, 409, {
        error: "This session is already managed by the streamer",
        code: "HANDOFF_ALREADY_MANAGED",
      });
      return;
    }

    // Non-destructive pre-flight: the same checks adopt runs before its kill,
    // answered now rather than after the agent told the user it is leaving.
    const resolved = await this.resolveExternalOwner(sessionId, "adopt");
    if (!resolved.ok) {
      json(res, resolved.status, {
        ...resolved.body,
        code:
          resolved.body.code ??
          (resolved.status === 404 ? "HANDOFF_NOT_DISCOVERED" : "HANDOFF_NO_PID"),
      });
      return;
    }
    if (resolved.owner.pid !== pid) {
      json(res, 400, {
        error: "That process does not own this session",
        code: "HANDOFF_SESSION_MISMATCH",
      });
      return;
    }

    // Re-checked after the awaits above, so two concurrent requests schedule one job.
    if (this.deferredAdopts.has(sessionId)) {
      json(res, 202, { scheduled: true, sessionId, ceilingMs: HANDOFF_CEILING_MS });
      return;
    }
    const abort = new AbortController();
    this.deferredAdopts.set(sessionId, abort);
    this.log.info(`[adopt] scheduled after-turn takeover of pid ${pid}`, {
      event: "session.adopt_scheduled",
      sessionId,
      pid,
    });
    void this.runDeferredAdopt(sessionId, pid, Date.now(), abort.signal, acceptIdle);
    json(res, 202, { scheduled: true, sessionId, ceilingMs: HANDOFF_CEILING_MS });
  }

  private async runDeferredAdopt(
    sessionId: string,
    pid: number,
    since: number,
    signal: AbortSignal,
    acceptIdle: boolean,
  ): Promise<void> {
    const dropped = (reason: string) =>
      this.log.warn(`[adopt] dropped after-turn takeover of pid ${pid}: ${reason}`, {
        event: "session.adopt_deferred_dropped",
        sessionId,
        pid,
        reason,
      });
    try {
      const outcome = await waitForTurnEnd({
        since,
        acceptIdle,
        read: () => readClaudeSessionRegistry(pid),
        isAlive: () => isPidAlive(pid),
        signal,
      });
      if (outcome !== "idle") {
        dropped(outcome);
        return;
      }
      const result = await this.adoptExternal(sessionId, { pid, signal });
      if (!result.ok) {
        dropped(String(result.body.code ?? `status_${result.status}`));
        return;
      }
      this.log.info(`[adopt] took over pid ${pid} after its turn`, {
        event: "session.adopt_deferred_fired",
        sessionId,
        pid,
      });
    } catch (err) {
      dropped(err instanceof Error ? err.message : String(err));
    } finally {
      if (this.deferredAdopts.get(sessionId)?.signal === signal)
        this.deferredAdopts.delete(sessionId);
    }
  }

  /** Stop every pending after-turn takeover; server shutdown calls this. */
  cancelDeferredAdopts(): void {
    for (const abort of this.deferredAdopts.values()) abort.abort();
    this.deferredAdopts.clear();
  }

  /**
   * The extra directories a conversation last ran with: the live session's,
   * else the registry row's. Neither Claude's JSONL nor Codex's rollout
   * records them, so a conversation with no row comes back with none.
   *
   * Recorded paths are re-checked rather than trusted: a directory deleted or
   * moved since is dropped and logged, and the resume goes ahead without it —
   * losing an extra directory is better than refusing the conversation.
   */
  private async recallAdditionalPaths(
    sessionId: string,
    historyId: string,
    provider: ProviderName,
    projectPath: string,
  ): Promise<string[]> {
    if (!capabilitiesFor(provider).multiDirectory) return [];
    const recorded =
      this.sessionStore.getManaged(sessionId)?.additionalPaths ??
      this.registryBoot.storedAdditionalPaths(sessionId);
    const candidates =
      recorded.length > 0 || historyId === sessionId
        ? recorded
        : this.registryBoot.storedAdditionalPaths(historyId);
    if (candidates.length === 0) return [];
    const browseRoot = this.browseRoot;
    if (!browseRoot) return [];
    const kept: string[] = [];
    for (const p of candidates) {
      try {
        kept.push(
          ...(await resolveAdditionalPaths(
            browseRoot,
            projectPath,
            [p],
            this.deps.browseUnrestricted(),
          )),
        );
      } catch (err) {
        this.log.warn(`[resume] dropping additional path ${p}`, {
          event: "session.additional_path_missing",
          sessionId,
          path: p,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return dropCoveredPaths(projectPath, kept);
  }

  /**
   * Validate `additionalPaths` from a start or resume body. Absent means none.
   * Entries resolve under the browse root and must be directories; ones the
   * primary or another entry already covers are dropped. A provider without
   * the `multiDirectory` capability is refused rather than silently given a
   * session that lacks the directories the client asked for.
   */
  private async resolveStartAdditionalPaths(
    provider: ProviderName,
    primaryPath: string,
    raw: unknown,
  ): Promise<{ ok: true; paths: string[] } | { ok: false; error: string; code: string }> {
    if (raw === undefined || raw === null) return { ok: true, paths: [] };
    const parsed = AdditionalPathsSchema.safeParse(raw);
    if (!parsed.success) {
      return {
        ok: false,
        error: `additionalPaths must be an array of at most ${MAX_ADDITIONAL_PATHS} non-empty strings`,
        code: "INVALID_ADDITIONAL_PATHS",
      };
    }
    if (parsed.data.length === 0) return { ok: true, paths: [] };
    if (!capabilitiesFor(provider).multiDirectory) {
      return {
        ok: false,
        error: `${provider} does not support additional directories`,
        code: "MULTI_DIRECTORY_UNSUPPORTED",
      };
    }
    if (!this.browseRoot) {
      return {
        ok: false,
        error: "File browsing not configured. Set browseRoot on the server.",
        code: "BROWSE_ROOT_NOT_SET",
      };
    }
    try {
      const paths = await resolveAdditionalPaths(
        this.browseRoot,
        primaryPath,
        parsed.data,
        this.deps.browseUnrestricted(),
      );
      return { ok: true, paths };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : "Invalid additional path",
        code: "INVALID_ADDITIONAL_PATHS",
      };
    }
  }

  allowSessionStart(req: IncomingMessage): boolean {
    return this.deps.checkSessionStartRateLimit(rateLimitKey(req));
  }

  agentStartDeps() {
    const agentRuns = this.deps.agentRuns();
    if (!agentRuns) return null;
    return {
      sessionStore: this.sessionStore,
      agentClient: this.agentClient,
      flowCatalogue: this.deps.flowCatalogue,
      agentRuns,
      conversationWriter: this.deps.conversationWriter ?? undefined,
      conversationsDir: this.cacheDir ? join(dirname(this.cacheDir), "conversations") : "",
      agentConfig: this.agentConfig,
      resolveProjectPath: (path: string) =>
        this.browseRoot
          ? resolveBrowsePath(this.browseRoot, path, this.deps.browseUnrestricted())
          : Promise.reject(
              new Error("File browsing not configured. Set browseRoot on the server."),
            ),
    };
  }

  announceSessionStart(req: IncomingMessage): void {
    this.deps.broadcastOrUnicastSessionList(req);
  }

  async handleStartSession(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.allowSessionStart(req)) {
      json(res, 429, {
        error: "Too many session start requests. Please wait before trying again.",
      });
      return;
    }
    const body = await readBody(req);
    if (isAgentStartBody(body)) {
      const startDeps = this.agentStartDeps();
      if (!startDeps) {
        json(
          res,
          503,
          agentErrorResponse(
            AgentErrorCode.INTERNAL_ERROR,
            "The session registry is not available",
          ),
        );
        return;
      }
      const result = await handleStartAgentSession(body, startDeps);
      json(res, result.status, result.body);
      if (result.status === 200) {
        this.announceSessionStart(req);
      }
      return;
    }
    const { path: relativePath, provider: requestedProvider, systemPrompt: clientPrompt } = body;

    let idempotencyKey: string | undefined;
    try {
      idempotencyKey = readIdempotencyKey(body as Record<string, unknown>);
    } catch (err) {
      json(res, 400, { error: err instanceof Error ? err.message : "Invalid idempotencyKey" });
      return;
    }

    if (requestedProvider !== undefined && !isProviderName(requestedProvider)) {
      json(res, 400, { error: "Invalid provider" });
      return;
    }
    const provider = canonicalizeProviderName(requestedProvider) ?? CLAUDE_CODE_PROVIDER;

    if (!this.browseRoot) {
      json(res, 403, {
        error: "File browsing not configured. Set browseRoot on the server.",
        code: "BROWSE_ROOT_NOT_SET",
      });
      return;
    }

    if (typeof relativePath !== "string") {
      json(res, 400, { error: "Missing path field" });
      return;
    }

    let resolvedPath: string;
    try {
      resolvedPath = await resolveBrowsePath(
        this.browseRoot,
        relativePath,
        this.deps.browseUnrestricted(),
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : "Invalid path";
      json(res, 400, { error: message });
      return;
    }

    const additional = await this.resolveStartAdditionalPaths(
      provider,
      resolvedPath,
      body.additionalPaths,
    );
    if (!additional.ok) {
      json(res, 400, { error: additional.error, code: additional.code });
      return;
    }
    const additionalPaths = additional.paths;

    // A retry of a start the client never saw the answer to (dropped
    // connection) replays the session already created instead of spawning a
    // second PTY. Only while the store still holds that session: a key whose
    // session has since been dropped (an abandoned start, a discarded empty
    // stop) is a fresh start.
    if (idempotencyKey) {
      const replayed = this.idempotency.get(START_IDEMPOTENCY_SCOPE, idempotencyKey);
      const replayedBody = replayed?.body as { id?: string; session?: { id: string } } | undefined;
      const replayedId = replayedBody?.session?.id ?? replayedBody?.id;
      const live = replayedId
        ? this.sessionStore.get(replayedId, this.deps.ptyAttachedIds())
        : undefined;
      if (replayed && live) {
        this.log.info(`[start.replay] ${live.id.slice(0, 8)} duplicate idempotencyKey`, {
          event: "session.start_idempotent_replay",
        });
        json(res, replayed.status, replayed.status === 200 ? { session: live } : replayed.body);
        return;
      }
    }

    this.discoveryCache = null;

    const systemPromptParts = [
      this.defaultSystemPrompt,
      this.deps.browseUnrestricted() ? null : BROWSE_SYSTEM_PROMPT(this.browseRoot),
      typeof clientPrompt === "string" ? clientPrompt : null,
    ].filter(Boolean);

    // Positional systemPrompt is the opening user turn (Codex, Cursor), not a
    // system-level instruction. Gate it so a fresh session never gets an
    // uninvited first message unless opted in.
    const includeSystemPrompt =
      capabilitiesFor(provider).systemPrompt === "flag" ||
      (capabilitiesFor(provider).systemPrompt === "positional" && this.codexSystemPromptEnabled);

    try {
      const session = await this.ptyManager.startFresh({
        provider,
        projectPath: resolvedPath,
        ...(additionalPaths.length > 0 && { additionalPaths }),
        projectName: body.projectName,
        ...(includeSystemPrompt && { systemPrompt: systemPromptParts.join("\n") }),
        claudeFlags: this.claudeFlags,
        claudeExtraArgs: this.claudeExtraArgs,
        ...(provider !== COPILOT_PROVIDER &&
          provider !== GROK_BUILD_PROVIDER &&
          this.deps.spawnFlagOverrides()),
      });

      this.sessionStore.addManaged(session);
      this.registryBoot.recordSessionSpawn(session);
      // Record at spawn, not at response: a retry landing during the startup
      // wait below must find this session, not spawn another.
      if (idempotencyKey) {
        this.idempotency.set(START_IDEMPOTENCY_SCOPE, idempotencyKey, {
          status: 202,
          body: { id: session.id, status: "pending" },
        });
      }

      // Live-v1 Copilot has no verified TUI readiness detector. The PTY is
      // attachable now (including its trust prompt); do not strand mobile on
      // a pending screen waiting for a session_ready event we cannot emit.
      // Live-v1 Grok Build has no captured TUI readiness detector. The PTY is
      // attachable now; do not strand mobile waiting for session_ready.
      // Muse is ready once its runner's start resolves: the handshake is the
      // readiness signal, and there is no terminal to wait for.
      if (
        provider === COPILOT_PROVIDER ||
        provider === GROK_BUILD_PROVIDER ||
        provider === MUSE_PROVIDER
      ) {
        if (provider === GROK_BUILD_PROVIDER) {
          this.sessionWatchers.watchForGrokTranscript(session.id, resolvedPath);
        }
        if (provider === MUSE_PROVIDER) {
          // Muse creates its log as the session opens, so it can be bound here,
          // before the caller can send a first prompt.
          await this.sessionWatchers.watchConversationFile(session.id);
          this.sessionWatchers.linkSessionToProject(session.id, resolvedPath, "");
        }
        const started = this.sessionStore.get(session.id, this.deps.ptyAttachedIds()) ?? session;
        if (idempotencyKey) {
          this.idempotency.set(START_IDEMPOTENCY_SCOPE, idempotencyKey, {
            status: 200,
            body: { session: started },
          });
        }
        json(res, 200, { session: started });
        this.deps.broadcastOrUnicastSessionList(req);
        return;
      }

      // Block for the PTY to actually reach waiting_input (or fail) so the
      // caller gets a trustworthy status instead of navigating on a guess.
      // Races against the same fallback window pty-manager itself uses for
      // prompt-marker detection, plus margin — if neither settles in time we
      // fall back to the old fire-and-forget shape rather than hang the request.
      const { outcome, session: settled } = await this.deps.waitForStartupOutcome(
        session.id,
        START_READY_TIMEOUT_MS,
      );
      const current = this.sessionStore.get(session.id, this.deps.ptyAttachedIds());

      if (outcome === "ready" && current) {
        if (idempotencyKey) {
          this.idempotency.set(START_IDEMPOTENCY_SCOPE, idempotencyKey, {
            status: 200,
            body: { session: current },
          });
        }
        json(res, 200, { session: current });
      } else if (outcome === "failed" && current) {
        // A failed start must stay retryable under the same key.
        if (idempotencyKey) this.idempotency.forget(START_IDEMPOTENCY_SCOPE, idempotencyKey);
        // The diagnosed reason rides on the settled session, not on the store
        // copy — same as the Codex resume path below. Reading only the store
        // here is what turned "the Claude binary is not accessible" into a
        // bare "exited before becoming ready".
        json(res, 502, {
          id: session.id,
          status: "idle",
          error: settled?.failureReason ?? "Session exited before becoming ready",
        });
      } else {
        // Timeout, or session vanished from the store — old async contract.
        json(res, 202, { id: session.id, status: "pending" });
      }

      if (provider === CODEX_CLI_PROVIDER) {
        // Wire up rollout-file binding once Codex creates its persisted session.
        this.sessionWatchers.watchForCodexRollout(session.id, resolvedPath);
      } else if (provider === CLAUDE_CODE_PROVIDER) {
        // Wire up JSONL watching once Claude creates the conversation file.
        this.sessionWatchers.watchForJsonl(session.id, resolvedPath);
      } else if (provider === CURSOR_PROVIDER) {
        // Cursor mints its own run id under agent-transcripts/; bind it so
        // GET /api/conversations/:placeholderId resolves like Codex.
        this.sessionWatchers.watchForCursorTranscript(session.id, resolvedPath);
      }

      this.deps.broadcastOrUnicastSessionList(req);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to start session";
      const statusCode =
        typeof (err as Error & { statusCode?: unknown }).statusCode === "number"
          ? (err as Error & { statusCode: number }).statusCode
          : 500;
      const code = (err as Error & { code?: unknown }).code;
      this.log.error(`[start] failed to start session: ${message}`, {
        event: "session.start_failed",
        error: message,
      });
      json(
        res,
        statusCode,
        typeof code === "string" ? { error: message, code } : { error: message },
      );
    }
  }

  async handleSetSessionName(
    sessionId: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    if (!this.cache) {
      json(res, 503, { error: "Cache not available" });
      return;
    }
    let parsed: { name?: string };
    try {
      parsed = await readBody(req);
    } catch (err) {
      if (err instanceof BodyTooLargeError) throw err;
      json(res, 400, { error: "Invalid JSON" });
      return;
    }
    const name = parsed.name?.trim();
    if (!name) {
      json(res, 400, { error: "name is required" });
      return;
    }
    this.cache.upsertSessionName(sessionId, name);
    json(res, 200, { ok: true });
  }

  /**
   * The Claude sessions a peer message can reach, so a client need not page the
   * whole session list for them. Empty while `peerMessaging` is off, since no row
   * then carries `canMessage`.
   */
  async handleListPeers(res: ServerResponse): Promise<void> {
    if (this.deps.rejectIfWarmingUp(res, "sessions")) return;
    await this.refreshDiscovery();
    const peers = this.sessionStore
      .list(this.deps.ptyAttachedIds())
      .filter((s) => s.canMessage)
      .map((s) => ({
        id: s.id,
        name: s.peerName ?? s.sessionName ?? s.projectName,
        projectName: s.projectName,
        ...(s.peerMention && { peerMention: s.peerMention }),
        peerAddress: s.peerAddress,
      }));
    json(res, 200, { peers });
  }

  handleGetSessionNames(res: ServerResponse): void {
    if (!this.cache) {
      json(res, 200, {});
      return;
    }
    json(res, 200, this.cache.listSessionNames());
  }
}
