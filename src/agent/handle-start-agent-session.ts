// src/agent/handle-start-agent-session.ts
//
// Pure function (deps + body in, response out) for multi-agent session
// creation. Server.ts wraps this in HTTP plumbing.

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  type FlowDefinition,
  type UserInputSignal,
  validateFlowDefinition,
} from "@threadbase-sh/agent-types";
import { nanoid } from "nanoid"; // already a transitive dep of tb-streamer
import type { AgentRun, AgentRunsRepository } from "../db/repositories/agent-runs.repository";
import { getLogger } from "../logger";
import { AgentStartBodySchema } from "../schemas/sessionStart.schema";
import type { ManagedSession } from "../types";
import type { AgentClient, Catalogue, StartSessionOpts } from "./agent-client";
import type { AgentConfig } from "./agent-config";
import { readAgentHistory } from "./agent-history";
import type { ConversationWriter } from "./conversation-writer";
import { AgentErrorCode, agentErrorResponse } from "./errors";
import type { FlowCatalogue } from "./flow-catalogue";
import { measureSignalPayload } from "./payload-guard";

const log = getLogger("agent-start");

export interface StartAgentSessionDeps {
  sessionStore: {
    addManaged: (session: ManagedSession) => void;
    initAgentSession: (sessionId: string, dedupeCapacity: number) => void;
    removeManaged: (sessionId: string) => boolean;
    getManaged: (sessionId: string) => ManagedSession | null | undefined;
  };
  /** Null while multi-agent runs are off. */
  agentClient: AgentClient | null;
  flowCatalogue: Pick<FlowCatalogue, "read"> | null;
  conversationsDir: string;
  agentConfig: AgentConfig;
  /** Resolves a body `path` the way a PTY start does; throws when it is not allowed. */
  resolveProjectPath: (path: string) => Promise<string>;
  agentRuns: Pick<
    AgentRunsRepository,
    "insert" | "findByRetryKey" | "remove" | "get" | "survivingLatestForConversation"
  >;
  conversationWriter?: Pick<ConversationWriter, "appendUserTurn" | "readTurns">;
}

export interface StartAgentSessionResult {
  status: number;
  body: Record<string, unknown>;
}

/** What a repeated retry key answers with: the session the first request made. */
function repeatResult(run: AgentRun, deps: StartAgentSessionDeps): StartAgentSessionResult {
  // A direct start cannot claim a key reserved by the approval API.
  if (run.requestId) return conflictResult();
  const session = deps.sessionStore.getManaged(run.sessionId);
  return {
    status: 200,
    body: {
      id: run.sessionId,
      sessionId: run.sessionId,
      conversationId: run.conversationId,
      status: session?.status ?? "idle",
      ...(run.latestTurnId && { turnId: run.latestTurnId }),
    },
  };
}

export function conflictResult(): StartAgentSessionResult {
  return {
    status: 409,
    body: agentErrorResponse(
      AgentErrorCode.IDEMPOTENCY_KEY_CONFLICT,
      "This idempotencyKey was used for a different request",
    ),
  };
}

export async function handleStartAgentSession(
  body: unknown,
  deps: StartAgentSessionDeps,
): Promise<StartAgentSessionResult> {
  const prepared = await prepareAgentSession(body, deps);
  if ("status" in prepared) return prepared;
  if ("existing" in prepared) return repeatResult(prepared.existing, deps);
  const { run } = prepared;
  if (!deps.agentRuns.insert(run) && run.retryKey) {
    const winner = deps.agentRuns.findByRetryKey(run.retryKey);
    return winner?.requestHash === run.requestHash ? repeatResult(winner, deps) : conflictResult();
  }
  const result = await launchAgentSession(prepared, deps);
  if (result.status !== 200) deps.agentRuns.remove(run.sessionId);
  return result;
}

interface PreparedSession {
  run: AgentRun;
  agentClient: AgentClient;
  startOpts: StartSessionOpts;
}

/** Validate and measure without writing a row or contacting the session workflow. */
export async function prepareAgentSession(
  body: unknown,
  deps: StartAgentSessionDeps,
  sessionId = nanoid(),
): Promise<PreparedSession | { existing: AgentRun } | StartAgentSessionResult> {
  const parsed = AgentStartBodySchema.safeParse(body ?? {});
  if (!parsed.success) {
    return {
      status: 400,
      body: agentErrorResponse(
        AgentErrorCode.INVALID_BODY,
        `Invalid start body: ${parsed.error.issues[0]?.message}`,
      ),
    };
  }
  const { flow, message, idempotencyKey } = parsed.data;

  // The server builds a client only while MULTI_AGENT_FLOW is on.
  if (!deps.agentClient || !deps.flowCatalogue) {
    return {
      status: 400,
      body: agentErrorResponse(
        AgentErrorCode.MULTI_AGENT_DISABLED,
        "Multi-agent runs are not enabled on this streamer",
      ),
    };
  }
  const agentClient = deps.agentClient;
  const flowCatalogue = deps.flowCatalogue;

  const requestedConversationId = parsed.data.conversationId ?? null;
  if (requestedConversationId) {
    // Resume — JSONL must exist
    const jsonlPath = join(deps.conversationsDir, `${requestedConversationId}.jsonl`);
    if (!existsSync(jsonlPath)) {
      return {
        status: 404,
        body: agentErrorResponse(
          AgentErrorCode.CONVERSATION_NOT_FOUND,
          `No conversation found for id ${requestedConversationId}`,
        ),
      };
    }
  }

  let projectPath = "";
  if (parsed.data.path !== undefined) {
    try {
      projectPath = await deps.resolveProjectPath(parsed.data.path);
    } catch (err) {
      return {
        status: 400,
        body: agentErrorResponse(
          AgentErrorCode.INVALID_BODY,
          err instanceof Error ? err.message : "Invalid path",
        ),
      };
    }
  }

  // A reused key must name the same request, or it is a client bug, not a retry.
  const requestHash = createHash("sha256")
    .update(
      JSON.stringify([
        projectPath,
        requestedConversationId,
        message ?? null,
        flow ?? parsed.data.definition,
      ]),
    )
    .digest("hex");
  if (idempotencyKey) {
    const existing = deps.agentRuns.findByRetryKey(idempotencyKey);
    if (existing) {
      return existing.requestHash === requestHash ? { existing } : conflictResult();
    }
  }

  // Any worker runs `default`; anything else needs a worker that has shown it
  // knows flows, asked again on every such start (KTD15).
  let definition: FlowDefinition | undefined;
  if (flow !== "default") {
    let catalogue: Catalogue;
    try {
      catalogue = await flowCatalogue.read();
    } catch (err) {
      log.warn("catalogue read failed; refusing a flow start", { flow, err });
      return {
        status: 503,
        body: agentErrorResponse(
          AgentErrorCode.FLOWS_UNAVAILABLE,
          "No worker that runs flows answered; only the default flow can start",
        ),
      };
    }
    if (parsed.data.definition !== undefined) {
      const faults = validateFlowDefinition(parsed.data.definition, {
        roles: catalogue.roles.map((role) => role.name),
        submitted: true,
      });
      if (faults.length) {
        return {
          status: 400,
          body: agentErrorResponse(
            AgentErrorCode.INVALID_FLOW_DEFINITION,
            "Invalid flow definition",
            {
              faults,
            },
          ),
        };
      }
      definition = parsed.data.definition as FlowDefinition;
    } else if (!catalogue.flows.some((f) => f.name === flow)) {
      return {
        status: 400,
        body: agentErrorResponse(AgentErrorCode.UNKNOWN_FLOW, `No flow named ${flow}`),
      };
    }
  }

  // Resuming a conversation that was already resumed carries on from its latest
  // session, or everything said there would be left out of the history. A
  // deleted latest session is skipped: its JSONL is gone, so the walk continues
  // from the newest session in the chain whose transcript is still there.
  const resumedId = requestedConversationId
    ? (deps.agentRuns.survivingLatestForConversation(requestedConversationId, (id) =>
        existsSync(join(deps.conversationsDir, `${id}.jsonl`)),
      )?.sessionId ?? requestedConversationId)
    : null;
  const conversationId = resumedId ?? sessionId;

  // The first message rides on the start (one Temporal call), so it is
  // measured here, before anything is recorded.
  let firstInput: UserInputSignal | undefined;
  if (message) {
    firstInput = {
      turnId: nanoid(),
      prompt: message,
      conversationHistory: resumedId ? await readAgentHistory(resumedId, deps) : [],
    };
    const measurement = measureSignalPayload(firstInput, deps.agentConfig.payload.limitBytes);
    if (measurement.exceedsLimit) {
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
  }

  const startOpts: StartSessionOpts = {
    ...(projectPath && { projectPath }),
    ...(flow !== undefined ? { flow } : { definition }),
    ...(firstInput && { firstInput }),
  };
  const run: AgentRun = {
    sessionId,
    conversationId,
    projectPath,
    flowName: flow ?? definition?.name ?? null,
    flowVersion: definition?.version != null ? String(definition.version) : null,
    workflowId: `session-${sessionId}`,
    retryKey: idempotencyKey ?? null,
    requestHash,
    status: "started",
    latestTurnId: firstInput?.turnId ?? null,
    latestEnding: null,
    firstMessage: null,
    definition: null,
    createdAt: Date.now(),
  };
  return { run, agentClient, startOpts };
}

/** The caller has already reserved the session and owns its retry key on failure. */
export async function launchAgentSession(
  { run, agentClient, startOpts }: PreparedSession,
  deps: StartAgentSessionDeps,
): Promise<StartAgentSessionResult> {
  const { sessionId, conversationId, projectPath } = run;
  const { firstInput } = startOpts;
  // Build a minimal ManagedSession. PTY-specific fields stay undefined/null;
  // the spec (§3.3) says they're returned as null in multi-agent mode.
  // `currentTurnId` is the turn lock: a first message takes it now, so an
  // input that races the start gets SESSION_BUSY.
  const session: ManagedSession = {
    id: sessionId,
    conversationId,
    projectPath,
    projectName: "",
    branch: "",
    status: "running",
    startedAt: new Date(),
    completedAt: null,
    promptCount: 0,
    lastOutput: "",
    currentTurnId: firstInput?.turnId ?? null,
  };

  const sentAt = Date.now();
  try {
    deps.sessionStore.addManaged(session);
    deps.sessionStore.initAgentSession(sessionId, deps.agentConfig.dedupe.perSessionCapacity);
    await agentClient.startSession(sessionId, startOpts);
  } catch (err) {
    deps.sessionStore.removeManaged(sessionId);
    const message = err instanceof Error ? err.message : "Temporal unavailable";
    return {
      status: 503,
      body: agentErrorResponse(AgentErrorCode.TEMPORAL_UNAVAILABLE, message),
    };
  }

  if (firstInput) {
    session.promptCount = 1;
    try {
      await deps.conversationWriter?.appendUserTurn({
        sessionId,
        turnId: firstInput.turnId,
        content: firstInput.prompt,
        timestamp: sentAt,
      });
    } catch (err) {
      // The worker has the prompt, so the request still succeeded.
      log.warn("could not save the user turn", { sessionId, turnId: firstInput.turnId, err });
    }
  }

  return {
    status: 200,
    // `id` is what the mobile app routes by; `sessionId` stays for existing consumers.
    body: {
      id: sessionId,
      sessionId,
      conversationId,
      status: "running",
      ...(firstInput && { turnId: firstInput.turnId }),
    },
  };
}
