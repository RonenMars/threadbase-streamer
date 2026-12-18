// src/agent/handle-send-agent-input.ts
//
// Pure function for multi-agent user-input. Server.ts wraps this in HTTP
// plumbing. Implements spec §3.2 + §5 (payload guard) + §6 (lock check).

import type { RerunChoice, StepRef, UserInputSignal } from "@threadbase-sh/agent-types";
import { nanoid } from "nanoid";
import type { ConversationCache } from "../conversation-cache";
import type { AgentRunsRepository } from "../db/repositories/agent-runs.repository";
import { getLogger } from "../logger";
import type { ManagedSession } from "../types";
import type { AgentClient } from "./agent-client";
import type { AgentConfig } from "./agent-config";
import type { ConversationWriter } from "./conversation-writer";
import { AgentErrorCode, agentErrorResponse } from "./errors";
import { mapTailToConversationTurns } from "./history-mapper";
import { measureSignalPayload, shouldLogTrajectory } from "./payload-guard";

const log = getLogger("agent.send-input");

export interface SendInputBody {
  text?: string;
  /** A rerun button, in place of a new message: run a stopped or failed run again, or continue it. */
  rerun?: RerunChoice;
}

function isRerun(value: unknown): value is RerunChoice {
  const v = value as RerunChoice | null;
  return (
    (v?.choice === "start" || v?.choice === "continue") &&
    typeof v.runId === "string" &&
    v.runId.length > 0
  );
}

/** The button's words, which the conversation shows as the person's line. */
function rerunLabel(rerun: RerunChoice, step: StepRef | undefined): string {
  if (rerun.choice === "start") return "Run again from the start";
  const name = typeof step?.label === "string" ? step.label : (step?.label.en ?? step?.id);
  return name ? `Continue from ${name}` : "Continue";
}

export interface SendAgentInputDeps {
  sessionStore: {
    getManaged: (sessionId: string) => ManagedSession | null;
  };
  cache: ConversationCache;
  agentClient: AgentClient;
  agentConfig: AgentConfig;
  conversationWriter?: Pick<ConversationWriter, "appendUserTurn"> | null;
  /** Keeps the run in flight in runtime.db, so it is found again after a restart. */
  agentRuns?: Pick<AgentRunsRepository, "recordTurn"> | null;
}

export interface SendAgentInputResult {
  status: number;
  body: Record<string, unknown>;
}

export async function handleSendAgentInput(
  sessionId: string,
  body: SendInputBody,
  deps: SendAgentInputDeps,
): Promise<SendAgentInputResult> {
  // 1. Validate body
  const { rerun } = body;
  if (rerun !== undefined && !isRerun(rerun)) {
    return {
      status: 400,
      body: agentErrorResponse(
        AgentErrorCode.INPUT_REQUIRED,
        '`rerun` must be { choice: "start" | "continue", runId }',
      ),
    };
  }
  if (!rerun && (typeof body.text !== "string" || body.text.length === 0)) {
    return {
      status: 400,
      body: agentErrorResponse(
        AgentErrorCode.INPUT_REQUIRED,
        "Body must contain a non-empty `text` field",
      ),
    };
  }

  // 2. Look up session
  const session = deps.sessionStore.getManaged(sessionId);
  if (!session) {
    return {
      status: 404,
      body: agentErrorResponse(AgentErrorCode.SESSION_NOT_FOUND, `Session ${sessionId} not found`),
    };
  }

  // 3. Session-busy check
  if (session.currentTurnId) {
    return {
      status: 429,
      body: agentErrorResponse(
        AgentErrorCode.SESSION_BUSY,
        "A turn is already in flight; retry shortly",
        { retryAfterMs: deps.agentConfig.sessionBusyRetryMs },
      ),
    };
  }

  const turnId = nanoid();
  // 4. Acquire the lock by setting currentTurnId before any I/O.
  session.currentTurnId = turnId;

  // 5. Build conversation history from cache
  const conversationId = session.conversationId ?? session.id;
  const tail = deps.cache.getConversationTail(conversationId);
  const conversationHistory = mapTailToConversationTurns(tail);

  // 6. Compose signal. A rerun's prompt is its label: the worker runs the
  // earlier run's message again and does not read it.
  const prompt = rerun ? rerunLabel(rerun, session.step) : (body.text as string);
  const signal: UserInputSignal = {
    turnId,
    prompt,
    conversationHistory,
    ...(rerun && { rerun: { choice: rerun.choice, runId: rerun.runId } }),
  };

  // 7. Payload-size guard
  const measurement = measureSignalPayload(signal, deps.agentConfig.payload.limitBytes);
  const turnCount = conversationHistory.length;
  if (shouldLogTrajectory(turnCount, measurement.bytes, deps.agentConfig.payload)) {
    log.warn(`session payload trajectory`, {
      sessionId,
      turnCount,
      observedBytes: measurement.bytes,
      limitBytes: deps.agentConfig.payload.limitBytes,
      pctOfLimit: Math.round((measurement.bytes / deps.agentConfig.payload.limitBytes) * 100),
    });
  }
  if (measurement.exceedsLimit) {
    session.currentTurnId = null; // release lock — no signal will be sent
    return {
      status: 413,
      body: agentErrorResponse(
        AgentErrorCode.SESSION_HISTORY_FULL,
        "Conversation history exceeds payload limit",
        {
          limitBytes: deps.agentConfig.payload.limitBytes,
          observedBytes: measurement.bytes,
        },
      ),
    };
  }

  // 8. Send signal. The prompt's timestamp is taken first so that it sorts
  // before an answer that lands while we are still here.
  const sentAt = Date.now();
  try {
    await deps.agentClient.sendUserInput(sessionId, signal);
  } catch (err) {
    session.currentTurnId = null; // release lock on failure
    const message = err instanceof Error ? err.message : "Temporal unavailable";
    return {
      status: 503,
      body: agentErrorResponse(AgentErrorCode.TEMPORAL_UNAVAILABLE, message),
    };
  }

  session.promptCount += 1;
  try {
    deps.agentRuns?.recordTurn(sessionId, turnId);
  } catch (err) {
    log.warn("could not record the run", { sessionId, turnId, err });
  }
  // The progress webhook may already have ended this turn.
  if (session.currentTurnId === turnId) session.status = "running";
  try {
    await deps.conversationWriter?.appendUserTurn({
      sessionId,
      turnId,
      content: prompt,
      timestamp: sentAt,
    });
  } catch (err) {
    // The worker has the prompt, so the request still succeeded.
    log.warn("could not save the user turn", { sessionId, turnId, err });
  }

  return { status: 202, body: { turnId, status: "queued" } };
}
