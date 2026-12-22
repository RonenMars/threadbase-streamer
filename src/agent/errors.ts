// src/agent/errors.ts
//
// Structured error codes for multi-agent HTTP endpoints.
// Existing PTY-mode endpoints keep their unstructured {error: "msg"} shape;
// the retrofit is captured in tb-multi-agent/docs/plans/structured-error-codes-retrofit.md.

export const AgentErrorCode = {
  SESSION_NOT_FOUND: "SESSION_NOT_FOUND",
  SESSION_HISTORY_FULL: "SESSION_HISTORY_FULL",
  SESSION_BUSY: "SESSION_BUSY",
  INVALID_SESSION_STATE: "INVALID_SESSION_STATE",
  CONVERSATION_NOT_FOUND: "CONVERSATION_NOT_FOUND",
  INPUT_REQUIRED: "INPUT_REQUIRED",
  INVALID_BODY: "INVALID_BODY",
  TEMPORAL_UNAVAILABLE: "TEMPORAL_UNAVAILABLE",
  NOT_APPLICABLE_IN_MULTI_AGENT_MODE: "NOT_APPLICABLE_IN_MULTI_AGENT_MODE",
  INTERNAL_ERROR: "INTERNAL_ERROR",
  // A start named a flow while this streamer has multi-agent runs off.
  MULTI_AGENT_DISABLED: "MULTI_AGENT_DISABLED",
  // A start reused an idempotencyKey with a different request.
  IDEMPOTENCY_KEY_CONFLICT: "IDEMPOTENCY_KEY_CONFLICT",
  // No worker answered the catalogue read in time, or the one that did
  // predates flows: only `default` can start.
  FLOWS_UNAVAILABLE: "FLOWS_UNAVAILABLE",
  // A start named a flow the worker's catalogue does not list.
  UNKNOWN_FLOW: "UNKNOWN_FLOW",
  INVALID_FLOW_DEFINITION: "INVALID_FLOW_DEFINITION",
  // A cancel reached a run whose worker predates flows and has no stop signal.
  RUN_STOP_UNSUPPORTED: "RUN_STOP_UNSUPPORTED",
  // The run, or that attempt's output, is not there to read.
  ATTEMPT_NOT_FOUND: "ATTEMPT_NOT_FOUND",
} as const;

export type AgentErrorCode = (typeof AgentErrorCode)[keyof typeof AgentErrorCode];

/**
 * Build a structured error response. `error` and `code` are canonical;
 * `extra` may carry hint fields like `retryAfterMs` or `limitBytes` but
 * cannot override the canonical fields.
 */
export function agentErrorResponse(
  code: AgentErrorCode,
  message: string,
  extra: Record<string, unknown> = {},
): { error: string; code: AgentErrorCode } & Record<string, unknown> {
  return { ...extra, error: message, code };
}
