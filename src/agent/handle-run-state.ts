// src/agent/handle-run-state.ts
//
// The run route: the session's latest run as the orchestrator holds it
// (runState on `turn-<turnId>`), which wins over whatever events reached us.
// Every read reconciles the session with it, so a run whose final event was
// lost ends on the next read, and a card the streamer forgot (a restart) is
// registered again.

import type { StepRef } from "@threadbase-sh/agent-types";
import type { AgentRunsRepository } from "../db/repositories/agent-runs.repository";
import { getLogger } from "../logger";
import type { PendingPermission } from "../server-wiring";
import type { PromptRegistry } from "../services/prompts/promptRegistry";
import type { ManagedSession, WSMessage } from "../types";
import type { AgentClient, RunState } from "./agent-client";
import { AgentErrorCode, agentErrorResponse } from "./errors";
import { closeSignoffGate, showSignoffGate } from "./signoff-prompt";

export type { RunState };

export interface RunStateDeps {
  sessionStore: {
    getManaged: (sessionId: string) => ManagedSession | null;
    updateManaged: (sessionId: string, updates: Partial<ManagedSession>) => unknown;
  };
  agentRuns: Pick<AgentRunsRepository, "get" | "recordEnding" | "recordTurn"> | null;
  agentClient: Pick<AgentClient, "getRunState" | "getAttemptOutput" | "sendGateAnswer"> | null;
  /** The session as clients see it, for the session_update frame. */
  getView: (sessionId: string) => unknown;
  wsHub: { broadcast: (m: WSMessage) => void };
  pendingPermission: Map<string, PendingPermission>;
  pendingPermissionKey: Map<string, string>;
  promptRegistry: PromptRegistry;
}

type Result = { status: number; body: Record<string, unknown> };

const log = getLogger("agent.run-state");

/** The run in flight, else the last one runtime.db recorded. */
function latestTurn(
  sessionId: string,
  deps: RunStateDeps,
): { found: boolean; turnId?: string; ending?: string } {
  const session = deps.sessionStore.getManaged(sessionId);
  const row = deps.agentRuns?.get(sessionId) ?? null;
  const turnId = session?.currentTurnId || row?.latestTurnId || undefined;
  const ending = row?.latestTurnId === turnId ? (row?.latestEnding ?? undefined) : undefined;
  return { found: !!(session || row), turnId, ending };
}

export async function handleGetRun(sessionId: string, deps: RunStateDeps): Promise<Result> {
  const { found, turnId, ending } = latestTurn(sessionId, deps);
  if (!found) {
    return {
      status: 404,
      body: agentErrorResponse(AgentErrorCode.SESSION_NOT_FOUND, "Session not found"),
    };
  }
  if (!turnId) return { status: 200, body: { run: null } };
  let state: RunState | undefined;
  try {
    state = await deps.agentClient?.getRunState(turnId);
  } catch (err) {
    log.info("run state unavailable", { sessionId, turnId, err });
  }
  // Past retention, or the orchestrator is away: what runtime.db last heard.
  if (!state)
    return { status: 200, body: { run: { turnId, stale: true, ...(ending && { ending }) } } };
  reconcileRun(sessionId, turnId, state, deps);
  return { status: 200, body: { run: { turnId, stale: false, ...state } } };
}

export async function handleGetAttempt(
  sessionId: string,
  step: string,
  attemptParam: string,
  deps: RunStateDeps,
): Promise<Result> {
  if (!/^[1-9]\d*$/.test(attemptParam)) {
    return {
      status: 400,
      body: agentErrorResponse(
        AgentErrorCode.INVALID_BODY,
        "attempt must be a whole number from 1",
      ),
    };
  }
  const attempt = Number(attemptParam);
  const { turnId } = latestTurn(sessionId, deps);
  if (!turnId) {
    return { status: 404, body: agentErrorResponse(AgentErrorCode.ATTEMPT_NOT_FOUND, "No run") };
  }
  let output: string | null;
  try {
    if (!deps.agentClient) throw new Error("multi-agent runs are off");
    output = await deps.agentClient.getAttemptOutput(turnId, step, attempt);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Temporal unavailable";
    return { status: 503, body: agentErrorResponse(AgentErrorCode.TEMPORAL_UNAVAILABLE, message) };
  }
  if (output === null) {
    return {
      status: 404,
      body: agentErrorResponse(AgentErrorCode.ATTEMPT_NOT_FOUND, "That attempt left no output"),
    };
  }
  return { status: 200, body: { turnId, step, attempt, output } };
}

/** The step a card asks from, as a progress event would name it. */
function cardStep(state: RunState, card: NonNullable<RunState["card"]>): StepRef | undefined {
  const index = state.steps.findIndex((s) => s.id === card.step);
  const step = state.steps[index];
  if (!step) return undefined;
  return {
    id: step.id,
    label: step.label ?? step.id,
    kind: step.kind,
    position: index + 1,
    attempt: card.attempt,
    ...(step.role && { role: step.role }),
  };
}

/**
 * Brings runtime.db and the session in line with what the orchestrator says
 * about one run: its ending stored, the turn lock taken or released, a card
 * it waits on registered and one it no longer waits on closed. A run other
 * than the session's current one leaves the session alone.
 */
export function reconcileRun(
  sessionId: string,
  turnId: string,
  state: RunState,
  deps: RunStateDeps,
): void {
  const session = deps.sessionStore.getManaged(sessionId);
  if (session?.currentTurnId && session.currentTurnId !== turnId) return;
  try {
    if (state.ending) deps.agentRuns?.recordEnding(sessionId, turnId, state.ending);
    else deps.agentRuns?.recordTurn(sessionId, turnId);
  } catch (err) {
    log.warn("could not record the run", { sessionId, turnId, err });
  }
  if (!session) return;

  const open = deps.pendingPermission.get(sessionId);
  if (open?.agentTurnId === turnId && open.gateId !== state.card?.gateId) {
    closeSignoffGate(deps, sessionId, "cancelled", state.ending ? "turn_done" : "gate_closed");
  }

  const updates: Partial<ManagedSession> = { flow: state.flow, eventTurnId: turnId };
  if (state.ending) {
    updates.ending = state.ending;
    if (session.currentTurnId === turnId) {
      updates.currentTurnId = null;
      updates.status = "waiting_input";
    }
  } else {
    updates.currentTurnId = turnId;
    updates.status = "running";
    // A stop already closed this run's card; it waits only for the run to end.
    if (state.card && session.stoppedTurnId !== turnId) {
      const step = cardStep(state, state.card);
      showSignoffGate(deps, sessionId, {
        prompt: state.card.question,
        ...(state.card.intent === "question" && { agentQuestion: true }),
        // The worker's card has no note marks: the card already up keeps its own.
        options:
          open?.gateId === state.card.gateId
            ? open.options
            : state.card.options.map((label, i) => ({ index: i + 1, label })),
        gateId: state.card.gateId,
        agentTurnId: turnId,
        flow: state.flow,
        ...(step && { step }),
      });
      updates.status = "waiting_input";
    }
  }
  deps.sessionStore.updateManaged(sessionId, updates);
  const view = deps.getView(sessionId);
  if (view) deps.wsHub.broadcast({ type: "session_update", session: view } as WSMessage);
}

/**
 * At boot, before the progress route takes posts: every session runtime.db
 * still has open goes back in the store, because the worker's sender treats a
 * 404 for an unknown session as final. A run with no ending keeps the turn
 * lock until a read of its state says otherwise. Returns the ids registered.
 */
export function registerOpenRuns(deps: {
  sessionStore: {
    getManaged: (sessionId: string) => ManagedSession | null;
    addManaged: (session: ManagedSession) => void;
    initAgentSession: (sessionId: string, dedupeCapacity: number) => void;
  };
  agentRuns: Pick<AgentRunsRepository, "listOpen">;
  dedupeCapacity: number;
}): string[] {
  const ids: string[] = [];
  for (const row of deps.agentRuns.listOpen()) {
    if (deps.sessionStore.getManaged(row.sessionId)) continue;
    const inFlight = row.latestTurnId && !row.latestEnding ? row.latestTurnId : null;
    deps.sessionStore.addManaged({
      id: row.sessionId,
      conversationId: row.conversationId,
      projectPath: row.projectPath,
      projectName: "",
      branch: "",
      status: inFlight ? "running" : "waiting_input",
      startedAt: new Date(row.createdAt),
      completedAt: null,
      promptCount: 0,
      lastOutput: "",
      currentTurnId: inFlight,
      ...(row.latestEnding && { ending: row.latestEnding as ManagedSession["ending"] }),
    });
    deps.sessionStore.initAgentSession(row.sessionId, deps.dedupeCapacity);
    ids.push(row.sessionId);
  }
  return ids;
}

/** Boot reread backoff: about 45 minutes in all, after which the run route's reads take over. */
export const RUN_REFRESH_DELAYS_MS = [5_000, 30_000, 120_000, 600_000, 1_800_000];

/** Reads each session's latest run again and reconciles it, retrying while the orchestrator is away. */
export async function refreshOpenRuns(
  sessionIds: string[],
  deps: RunStateDeps,
  delaysMs: number[] = RUN_REFRESH_DELAYS_MS,
): Promise<void> {
  await Promise.all(
    sessionIds.map(async (sessionId) => {
      const { turnId } = latestTurn(sessionId, deps);
      if (!turnId || !deps.agentClient) return;
      for (let attempt = 0; ; attempt++) {
        try {
          reconcileRun(sessionId, turnId, await deps.agentClient.getRunState(turnId), deps);
          return;
        } catch (err) {
          if (attempt >= delaysMs.length) {
            log.warn("run state unavailable after restart", { sessionId, turnId, err });
            return;
          }
          await new Promise((r) => setTimeout(r, delaysMs[attempt]).unref());
        }
      }
    }),
  );
}
