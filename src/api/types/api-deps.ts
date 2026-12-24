import type { IncomingMessage, ServerResponse } from "http";
import type { WebSocket } from "ws";
import type { AgentClient } from "../../agent/agent-client";
import type { AgentConfig } from "../../agent/agent-config";
import type { ConversationWriter } from "../../agent/conversation-writer";
import type { FlowCatalogue } from "../../agent/flow-catalogue";
import type { ClaudeFlagValues, FlagDefinition } from "../../claude-flags";
import type { ConversationCache } from "../../conversation-cache";
import type { CacheMetadataRepository } from "../../db/repositories/cacheMetadata.repository";
import type { ConversationsRepository } from "../../db/repositories/conversations.repository";
import type { DevicesRepository } from "../../db/repositories/devices.repository";
import type { ManagedSessionsRepository } from "../../db/repositories/managed-sessions.repository";
import type { ProjectsRepository } from "../../db/repositories/projects.repository";
import type { PushRepository } from "../../db/repositories/push.repository";
import type { SessionsRepository } from "../../db/repositories/sessions.repository";
import type { RuntimeStore } from "../../db/runtime-store";
import type { E2eeContext } from "../../e2ee/context";
import type {
  FeatureFlagDefinition,
  FeatureFlagId,
  FeatureFlagSource,
  ResolvedFeatureFlags,
} from "../../feature-flags";
import type { LiveSessionManager } from "../../live-session-manager";
import type { RelayState } from "../../relay/connector";
import type { PendingPermission } from "../../server-wiring";
import type { CacheIntegrityMonitor } from "../../services/cache-integrity/cacheIntegrityMonitor";
import type { HostPressureMonitor } from "../../services/host-pressure/hostPressure";
import type { PromptRegistry } from "../../services/prompts/promptRegistry";
import type { ExpoPushSender } from "../../services/push/expoPushSender";
import type { WaitingInputNotifier } from "../../services/push/waitingInputNotifier";
import type { Principal } from "../../services/security/capabilities";
import type { ReconcileVerdict } from "../../services/sessions/reconcileSessions";
import type { SessionStore } from "../../session-store";
import type { ServerConfig } from "../../types";
import type { WSHub } from "../../ws-hub";

import type { SessionHandlers } from "../handlers/sessions.handlers";

export type ApiDeps = {
  runRequests: Pick<
    SessionHandlers,
    "agentStartDeps" | "allowSessionStart" | "announceSessionStart"
  >;
  apiKey: string;
  scanProfiles: ServerConfig["scanProfiles"];
  localNoAuth: boolean;
  logMenubarRequests: boolean;
  rotateApiKey: () => { newKey: string; persisted: boolean };
  claudeFlagsConfig: () => {
    registry: readonly FlagDefinition[];
    values: ClaudeFlagValues;
    extraArgs: string | null;
    overriddenByExtraArgs: { model?: string; effort?: string };
    persisted: boolean;
  };
  setClaudeFlagsConfig: (
    values: ClaudeFlagValues,
    extraArgs: string | undefined,
  ) => {
    values: ClaudeFlagValues;
    extraArgs: string | null;
    overriddenByExtraArgs: { model?: string; effort?: string };
    persisted: boolean;
  };
  featureFlagsConfig: () => {
    registry: readonly FeatureFlagDefinition[];
    values: ResolvedFeatureFlags;
    sources: Record<FeatureFlagId, FeatureFlagSource>;
  };
  publicUrl: string | null;
  relayUrl: string | null;
  /** A getter: the root is realpath-resolved after the deps are built. */
  browseRoot: () => string | null;
  /** `unrestrictedBrowse` flag: paths may leave `browseRoot`. */
  browseUnrestricted: () => boolean;
  browserCors: string | undefined;
  ptyManager: LiveSessionManager;
  sessionStore: SessionStore;
  wsHub: WSHub;
  cache: () => ConversationCache | null;
  isExcludedSubagent?: (id: string) => Promise<boolean>;
  cacheMonitor: () => CacheIntegrityMonitor | null;
  hostPressureMonitor: () => HostPressureMonitor | null;
  /** Push registration + delivery state (C7). Null when the cache DB is unavailable. */
  pushRepo: () => PushRepository | null;
  /**
   * Whether Live Activity push is actually running on this server — the same
   * fact the boot log reports as `live_activity.enabled`. Asked of the server
   * rather than re-derived from the environment, because APNs credentials alone
   * do not enable it: the sender is only wired when the token store opened too.
   */
  liveActivityPushEnabled: () => boolean;
  /**
   * Whether "your turn" notifications over Expo's relay are wired — true once the
   * token store opened, since that transport needs no credential of its own.
   */
  expoPushEnabled: () => boolean;
  /** The Expo sender, for the test-push endpoint. Null while notifications are unwired. */
  expoPushSender: () => ExpoPushSender | null;
  /** Sends the needs-you push for a multi-agent card. Null while notifications are unwired. */
  waitingInputNotifier: () => WaitingInputNotifier | null;

  /** Paired-device registry (C5). Null when the cache DB is unavailable. */
  devicesRepo: () => DevicesRepository | null;
  projectsRepo: () => ProjectsRepository | null;
  conversationsRepo: () => ConversationsRepository | null;
  sessionsRepo: () => SessionsRepository | null;
  cacheMetadataRepo: () => CacheMetadataRepository | null;
  /** Authoritative session registry (~/.threadbase/runtime.db). Null when it failed to open. */
  runtimeStore: () => RuntimeStore | null;
  /** Rows of that registry. Null when it failed to open. */
  managedSessionsRepo: () => ManagedSessionsRepository | null;
  /** This boot's reconcile verdicts, by session id. Empty before it has run. */
  sessionVerdicts: () => Map<string, ReconcileVerdict>;
  /** The relay connector's state. Optional so focused test harnesses need not supply it. */
  relayState?: () => RelayState;
  /** This server's own base URL, for `/mcp` to call back on. Absent when `remoteMcp` is off, which leaves `/mcp` unmounted. */
  mcpSelfUrl?: () => string;
  ptyAttachedIds: () => Set<string>;
  // Session handler delegates — called by Hono handlers, implemented by StreamerServer
  handleListSessions: (url: URL, res: ServerResponse) => Promise<void>;
  handleSessionsCount: (res: ServerResponse) => void;
  handleGetRecentSessions: (url: URL, res: ServerResponse) => void;
  handleGetSessionNames: (res: ServerResponse) => void;
  handleListPeers: (res: ServerResponse) => Promise<void>;
  handleGetSession: (sessionId: string, res: ServerResponse) => Promise<void>;
  handleGetOutput: (sessionId: string, res: ServerResponse, lines?: string) => Promise<void>;
  handleGetSkills: (sessionId: string, res: ServerResponse) => Promise<void>;
  handleListSessionFiles: (sessionId: string, url: URL, res: ServerResponse) => Promise<void>;
  handleSearchSessionFiles: (sessionId: string, url: URL, res: ServerResponse) => Promise<void>;
  handleSendInput: (sessionId: string, req: IncomingMessage, res: ServerResponse) => Promise<void>;
  handleRawKey: (sessionId: string, req: IncomingMessage, res: ServerResponse) => Promise<void>;
  handleSendAnswer: (sessionId: string, req: IncomingMessage, res: ServerResponse) => Promise<void>;
  handlePromptAnswer: (
    sessionId: string,
    req: IncomingMessage,
    res: ServerResponse,
  ) => Promise<void>;
  handlePermissionAnswer: (
    sessionId: string,
    req: IncomingMessage,
    res: ServerResponse,
  ) => Promise<void>;
  handleCancel: (sessionId: string, res: ServerResponse) => Promise<void>;
  handleGetRun: (sessionId: string, res: ServerResponse) => Promise<void>;
  handleGetRunAttempt: (
    sessionId: string,
    step: string,
    attempt: string,
    res: ServerResponse,
  ) => Promise<void>;
  handleStopSession: (
    sessionId: string,
    res: ServerResponse,
    opts?: { when?: "now" | "idle"; ignoreWatchers?: boolean; delete?: boolean },
  ) => Promise<void>;
  handleKillSession: (
    sessionId: string,
    res: ServerResponse,
    opts?: { delete?: boolean },
  ) => Promise<void>;
  handleHandoffSession: (
    sessionId: string,
    req: IncomingMessage,
    res: ServerResponse,
  ) => Promise<void>;
  handleSetSessionName: (
    sessionId: string,
    req: IncomingMessage,
    res: ServerResponse,
  ) => Promise<void>;
  handleSetSessionModel: (
    sessionId: string,
    req: IncomingMessage,
    res: ServerResponse,
  ) => Promise<void>;
  handleSetSessionEffort: (
    sessionId: string,
    req: IncomingMessage,
    res: ServerResponse,
  ) => Promise<void>;
  handleUploadFile: (sessionId: string, req: IncomingMessage, res: ServerResponse) => Promise<void>;
  handleAdopt: (sessionId: string, res: ServerResponse) => Promise<void>;
  handleAdoptAfterTurn: (
    sessionId: string,
    req: IncomingMessage,
    res: ServerResponse,
  ) => Promise<void>;
  handleTerminate: (sessionId: string, res: ServerResponse) => Promise<void>;
  handleFork: (sessionId: string, req: IncomingMessage, res: ServerResponse) => Promise<void>;
  handleResume: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  handleStartSession: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  // Conversations / search / projects / browse / pair delegates
  handleListConversations: (url: URL, res: ServerResponse) => Promise<void>;
  handleConversationsCount: (url: URL, res: ServerResponse) => Promise<void>;
  handleGetConversation: (
    id: string,
    url: URL,
    res: ServerResponse,
    ifNoneMatch?: string,
  ) => Promise<void>;
  handleSearch: (url: URL, res: ServerResponse) => Promise<void>;
  handleSearchQuery: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  handleSearchTarget: (id: string, req: IncomingMessage, res: ServerResponse) => Promise<void>;
  handleListProjects: (url: URL, res: ServerResponse) => void;
  handleGetPopularProjects: (url: URL, res: ServerResponse) => void;
  handleGetProjectSummaries: (url: URL, res: ServerResponse) => void | Promise<void>;
  handlePairStart: (res: ServerResponse) => void;
  handlePairExchange: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  handleBrowse: (url: URL, res: ServerResponse) => Promise<void>;
  handleMkdir: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  // WebSocket lifecycle delegates. `principal` is captured at the upgrade and
  // is what lets a frame be authorized; null means the request took a bypass
  // path (today only --local-no-auth) and carries that path's full authority.
  /**
   * `context` is present only for a socket that presented a valid ticket. Its
   * absence is the legacy plaintext path, which must keep working (§8, dual
   * paths).
   */
  handleWsOpen: (ws: WebSocket, context?: E2eeContext) => void;
  handleWsMessage: (ws: WebSocket, raw: unknown, principal: Principal | null) => void;
  handleWsClose: (ws: WebSocket) => void;
  // Multi-agent mode. Null when MULTI_AGENT_FLOW is OFF.
  agentClient: AgentClient | null;
  /** The worker's catalogue and whether a read has proven it; null like agentClient. */
  flowCatalogue: FlowCatalogue | null;
  conversationWriter: ConversationWriter | null;
  agentConfig: AgentConfig;
  /** The open permission card per session; the progress route opens sign-off gates here. */
  pendingPermission: Map<string, PendingPermission>;
  pendingPermissionKey: Map<string, string>;
  /** Sign-off gates are registered here too, beside the legacy card. */
  promptRegistry: PromptRegistry;
};
