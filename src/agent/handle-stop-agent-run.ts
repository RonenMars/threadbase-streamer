// src/agent/handle-stop-agent-run.ts
//
// Pure function (deps in, response out) for stopping a multi-agent run while
// keeping its session: signal the session workflow's stop with the turn id
// (KTD9), and only once Temporal has taken it close the open card (KTD18), so
// a stop that fails leaves the card answerable.

import type { RunEnding } from "@threadbase-sh/agent-types";
import type { ManagedSession, WSMessage } from "../types";
import type { AgentClient } from "./agent-client";
import { AgentErrorCode, agentErrorResponse } from "./errors";

export interface StopAgentRunDeps {
  sessionStore: {
    getManaged: (sessionId: string) => ManagedSession | null;
    updateManaged: (sessionId: string, updates: Partial<ManagedSession>) => ManagedSession | null;
  };
  /** The session as clients see it, for the session_update frame. */
  getView: (sessionId: string) => unknown;
  agentClient: Pick<AgentClient, "stopRun">;
  /** Retires the session's sign-off card if it belongs to this turn. */
  closeGate: (turnId: string) => void;
  recordEnding: (sessionId: string, turnId: string, ending: RunEnding) => void;
  broadcast: (msg: WSMessage) => void;
}

export async function handleStopAgentRun(
  sessionId: string,
  deps: StopAgentRunDeps,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const session = deps.sessionStore.getManaged(sessionId);
  if (!session) return { status: 404, body: { error: "Session not found" } };
  const turnId = session.currentTurnId;
  // No run in progress, or this one is already stopping: nothing to send.
  if (!turnId || session.stoppedTurnId === turnId) return { status: 200, body: { ok: true } };

  const started = session.eventTurnId === turnId;
  // Every event from a worker that can stop a run names its flow; one from
  // before flows has no stop signal to send (KTD25).
  if (started && !session.flow) {
    return {
      status: 409,
      body: agentErrorResponse(
        AgentErrorCode.RUN_STOP_UNSUPPORTED,
        "This worker cannot stop a run; end the session instead",
      ),
    };
  }

  try {
    await deps.agentClient.stopRun(sessionId, turnId);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Temporal unavailable";
    return { status: 503, body: agentErrorResponse(AgentErrorCode.TEMPORAL_UNAVAILABLE, message) };
  }
  deps.sessionStore.updateManaged(sessionId, { stoppedTurnId: turnId });
  deps.closeGate(turnId);
  if (started) return { status: 200, body: { ok: true } };

  // A run that never reported may never report its end either (no worker
  // picked it up), so the streamer ends it, and the progress route drops
  // anything it sends later (AE25).
  deps.sessionStore.updateManaged(sessionId, {
    currentTurnId: null,
    status: "waiting_input",
    ending: "stopped",
  });
  deps.recordEnding(sessionId, turnId, "stopped");
  deps.broadcast({
    type: "agent_output",
    sessionId,
    turnId,
    role: "worker",
    content: "",
    stage: "done",
    ending: "stopped",
    ...(session.flow && { flow: session.flow }),
  } as WSMessage);
  const view = deps.getView(sessionId);
  if (view) deps.broadcast({ type: "session_update", session: view } as WSMessage);
  return { status: 200, body: { ok: true } };
}
