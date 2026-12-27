export {
  type AgentClient,
  type AgentClientOpts,
  createAgentClient,
} from "./agent/agent-client";
// Multi-agent mode surface. Consumed by tb-multi-agent integration tests and
// by any external integrator wiring up the agent pipeline. See
// docs/multi-agent-mode.md for operator-facing context.
export { type AgentConfig, readAgentConfig } from "./agent/agent-config";
export {
  type AppendArgs,
  type ConversationWriter,
  createConversationWriter,
} from "./agent/conversation-writer";
export { createProgressDedupeLRU, type ProgressDedupeLRU } from "./agent/dedupe";
export { createProgressRoutes } from "./api/routes/progress.routes";
export { generateApiKey, loadOrCreateApiKey, validateApiKey } from "./auth";
export type { DbConfig } from "./db";
export { createPool, getDbConfig, isDbEnabled, maskConnectionString } from "./db";
export { LiveSessionManager } from "./live-session-manager";
export { discoverClaudeProcesses } from "./process-discovery";
export {
  CLAUDE_CODE_PROVIDER,
  CODEX_CLI_PROVIDER,
  COPILOT_PROVIDER,
  CURSOR_PROVIDER,
  canonicalizeProviderName,
  commandNameForProvider,
  GROK_BUILD_PROVIDER,
  isProviderName,
  isProviderResumable,
  LEGACY_CURSOR_PROVIDER,
  MUSE_PROVIDER,
  PROVIDER_NAMES,
  type ProviderName,
} from "./providers";
export { PTYManager } from "./pty-manager";
export {
  PROMPT_SCHEMA_VERSION,
  type Prompt,
  type PromptAnswer,
  PromptAnswerSchema,
  type PromptOption,
  PromptOptionSchema,
  type PromptQuestion,
  PromptQuestionSchema,
  type PromptResponse,
  PromptResponseSchema,
  PromptSchema,
} from "./schemas/prompt.schema";
export { StreamerServer } from "./server";
export { ConversationWatcher } from "./services/conversations/conversationWatcher";
export { SessionStore } from "./session-store";
export * from "./types";
export { WSHub } from "./ws-hub";
