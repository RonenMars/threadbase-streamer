// src/agent/agent-client.ts
//
// Thin Temporal client wrapper used by tb-streamer in multi-agent mode.
// Does NOT import workflow code from tb-multi-agent — we identify the
// workflow and its signals/queries by name. The workflow's wire contract
// lives in @threadbase-sh/agent-types.

import type { Client } from "@temporalio/client";
import type { FlowDefinition, GateAnswerSignal, UserInputSignal } from "@threadbase-sh/agent-types";
import { nanoid } from "nanoid";

// `defineSignal` / `defineQuery` only ship in `@temporalio/workflow` (a worker-
// side package we deliberately do NOT pull into the streamer). The handle
// methods `.signal(...)` and `.query(...)` accept either a plain string OR a
// definition object with `{ type, name }`. We construct minimal definition
// objects here — Temporal matches by name, the rest of the shape is virtual
// branding.
//
// Same identifiers as tb-multi-agent's src/workflows/signals.ts.
const userInputSignal = { type: "signal", name: "userInput" } as unknown as {
  type: "signal";
  name: "userInput";
};
const gateAnswerSignal = { type: "signal", name: "gateAnswer" } as unknown as {
  type: "signal";
  name: "gateAnswer";
};
const stopSignal = { type: "signal", name: "stop" } as unknown as {
  type: "signal";
  name: "stop";
};
const stageQuery = { type: "query", name: "stage" } as unknown as {
  type: "query";
  name: "stage";
};

const ORCHESTRATOR_WORKFLOW_TYPE = "orchestratorWorkflow";
const CATALOGUE_WORKFLOW_TYPE = "catalogueWorkflow";
/** Past this, no worker answered: Temporal times the read out itself. */
const CATALOGUE_TIMEOUT = "5s";

/** What `catalogueWorkflow` returns (tb-multi-agent src/flows.ts). */
export interface Catalogue {
  flows: FlowDefinition[];
  roles: { name: string; description?: string; mayAsk: boolean }[];
}

export interface StartSessionOpts {
  /** Lets the worker's repo-aware roles run in that directory. */
  projectPath?: string;
  /** A flow from the worker's catalogue; `definition` takes its place for a submitted one. */
  flow?: string;
  definition?: FlowDefinition;
  /** Sent as the first `userInput` in the same call that starts the workflow. */
  firstInput?: UserInputSignal;
}

export interface AgentClient {
  startSession(sessionId: string, opts?: StartSessionOpts): Promise<string>;
  sendUserInput(sessionId: string, payload: UserInputSignal): Promise<void>;
  /** The gate belongs to the turn's child workflow (`turn-<turnId>`), not the session. */
  sendGateAnswer(turnId: string, payload: GateAnswerSignal): Promise<void>;
  /** Stops one run and keeps the session: the session workflow forwards it to the running turn. */
  stopRun(sessionId: string, turnId: string): Promise<void>;
  endSession(sessionId: string): Promise<void>;
  getSessionStage(sessionId: string): Promise<string>;
  /** Asks a worker for its flows and roles; rejects when none answers in time. */
  readCatalogue(): Promise<Catalogue>;
}

export interface AgentClientOpts {
  temporalClient: Client;
  taskQueue: string;
}

const sessionWorkflowId = (sessionId: string): string => `session-${sessionId}`;

export function createAgentClient({ temporalClient, taskQueue }: AgentClientOpts): AgentClient {
  return {
    async startSession(sessionId: string, opts: StartSessionOpts = {}): Promise<string> {
      const { firstInput, ...rest } = opts;
      const workflowOpts = Object.fromEntries(
        Object.entries(rest).filter(([, v]) => v !== undefined),
      );
      const options = {
        taskQueue,
        workflowId: sessionWorkflowId(sessionId),
        args: Object.keys(workflowOpts).length ? [sessionId, workflowOpts] : [sessionId],
        workflowIdReusePolicy: "REJECT_DUPLICATE",
      };
      // One call, so a start can never leave a workflow waiting for a first
      // message the streamer failed to send.
      const handle = firstInput
        ? await temporalClient.workflow.signalWithStart(ORCHESTRATOR_WORKFLOW_TYPE, {
            ...options,
            signal: userInputSignal,
            signalArgs: [firstInput],
          } as any)
        : await temporalClient.workflow.start(ORCHESTRATOR_WORKFLOW_TYPE, options as any);
      return handle.workflowId;
    },
    async sendUserInput(sessionId: string, payload: UserInputSignal): Promise<void> {
      await temporalClient.workflow
        .getHandle(sessionWorkflowId(sessionId))
        .signal(userInputSignal as any, payload);
    },
    async sendGateAnswer(turnId: string, payload: GateAnswerSignal): Promise<void> {
      await temporalClient.workflow
        .getHandle(`turn-${turnId}`)
        .signal(gateAnswerSignal as any, payload);
    },
    async stopRun(sessionId: string, turnId: string): Promise<void> {
      await temporalClient.workflow
        .getHandle(sessionWorkflowId(sessionId))
        .signal(stopSignal as any, { turnId });
    },
    async endSession(sessionId: string): Promise<void> {
      await temporalClient.workflow.getHandle(sessionWorkflowId(sessionId)).cancel();
    },
    async getSessionStage(sessionId: string): Promise<string> {
      return temporalClient.workflow
        .getHandle(sessionWorkflowId(sessionId))
        .query(stageQuery as any);
    },
    async readCatalogue(): Promise<Catalogue> {
      return temporalClient.workflow.execute(CATALOGUE_WORKFLOW_TYPE, {
        taskQueue,
        workflowId: `catalogue-${nanoid()}`,
        workflowExecutionTimeout: CATALOGUE_TIMEOUT,
      });
    },
  };
}
