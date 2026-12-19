// __tests__/agent/agent-client.test.ts
import type { UserInputSignal } from "@threadbase-sh/agent-types";
import { describe, expect, it, vi } from "vitest";
import { createAgentClient } from "../../src/agent/agent-client";

function makeFakeTemporalClient() {
  const start = vi.fn(async (_wf: unknown, opts: any) => ({
    workflowId: opts.workflowId,
  }));
  const signal = vi.fn(async () => undefined);
  const cancel = vi.fn(async () => undefined);
  const query = vi.fn(async () => "idle");

  const signalWithStart = vi.fn(async (_wf: unknown, opts: any) => ({
    workflowId: opts.workflowId,
  }));

  const execute = vi.fn(async () => ({ flows: [], roles: [] }));

  const handle = { signal, cancel, query };

  return {
    workflow: {
      start,
      signalWithStart,
      execute,
      getHandle: vi.fn(() => handle),
    },
    __spies: {
      start,
      signal,
      cancel,
      query,
      getHandle: undefined as undefined,
    },
  };
}

describe("AgentClient", () => {
  it("startSession uses session-<id> as the workflowId and REJECT_DUPLICATE reuse policy", async () => {
    const fake = makeFakeTemporalClient();
    const client = createAgentClient({
      temporalClient: fake as any,
      taskQueue: "agent-tasks",
    });

    const wfId = await client.startSession("sess_abc");
    expect(wfId).toBe("session-sess_abc");

    const callArgs = fake.workflow.start.mock.calls[0]?.[1];
    expect(callArgs.workflowId).toBe("session-sess_abc");
    expect(callArgs.taskQueue).toBe("agent-tasks");
    expect(callArgs.args).toEqual(["sess_abc"]);
    expect(callArgs.workflowIdReusePolicy).toBe("REJECT_DUPLICATE");
  });

  it("startSession passes projectPath as the second workflow argument", async () => {
    const fake = makeFakeTemporalClient();
    const client = createAgentClient({ temporalClient: fake as any, taskQueue: "agent-tasks" });

    await client.startSession("sess_path", { projectPath: "/work/repo" });
    expect(fake.workflow.start.mock.calls[0]?.[1].args).toEqual([
      "sess_path",
      { projectPath: "/work/repo" },
    ]);
  });

  it("startSession passes the flow, or a definition, in the workflow options", async () => {
    const fake = makeFakeTemporalClient();
    const client = createAgentClient({ temporalClient: fake as any, taskQueue: "agent-tasks" });

    await client.startSession("s1", { projectPath: "/work/repo", flow: "build-feature" });
    expect(fake.workflow.start.mock.calls[0]?.[1].args).toEqual([
      "s1",
      { projectPath: "/work/repo", flow: "build-feature" },
    ]);

    const definition = { name: "mine", steps: [{ id: "a", role: "coder" }] };
    await client.startSession("s2", { definition: definition as any });
    expect(fake.workflow.start.mock.calls[1]?.[1].args).toEqual(["s2", { definition }]);
  });

  it("startSession with a first input starts the workflow and signals it in one call", async () => {
    const fake = makeFakeTemporalClient();
    const client = createAgentClient({ temporalClient: fake as any, taskQueue: "agent-tasks" });
    const firstInput: UserInputSignal = { turnId: "t1", prompt: "go", conversationHistory: [] };

    const wfId = await client.startSession("s1", { flow: "build-feature", firstInput });
    expect(wfId).toBe("session-s1");
    expect(fake.workflow.start).not.toHaveBeenCalled();
    expect(fake.workflow.signalWithStart).toHaveBeenCalledOnce();
    const [type, opts] = fake.workflow.signalWithStart.mock.calls[0] as [string, any];
    expect(type).toBe("orchestratorWorkflow");
    expect(opts.workflowId).toBe("session-s1");
    expect(opts.taskQueue).toBe("agent-tasks");
    expect(opts.workflowIdReusePolicy).toBe("REJECT_DUPLICATE");
    expect(opts.args).toEqual(["s1", { flow: "build-feature" }]);
    expect(opts.signal.name).toBe("userInput");
    expect(opts.signalArgs).toEqual([firstInput]);
  });

  it("sendUserInput signals the right handle with the userInput payload", async () => {
    const fake = makeFakeTemporalClient();
    const client = createAgentClient({
      temporalClient: fake as any,
      taskQueue: "x",
    });
    await client.startSession("sess_signal");

    const payload: UserInputSignal = {
      turnId: "turn-x",
      prompt: "hello",
      conversationHistory: [],
    };
    await client.sendUserInput("sess_signal", payload);

    expect(fake.workflow.getHandle).toHaveBeenCalledWith("session-sess_signal");
    // The signal call should pass an object whose .name is 'userInput' and
    // the payload as a single arg.
    const sigCall = (fake as any).workflow.getHandle().signal.mock.calls[0];
    expect(sigCall[0].name).toBe("userInput");
    expect(sigCall[1]).toEqual(payload);
  });

  it("sendGateAnswer signals the turn's child workflow, not the session", async () => {
    const fake = makeFakeTemporalClient();
    const client = createAgentClient({ temporalClient: fake as any, taskQueue: "x" });
    await client.sendGateAnswer("turn_7", { gateId: "g1", optionIndex: 2 });

    expect(fake.workflow.getHandle).toHaveBeenCalledWith("turn-turn_7");
    const sigCall = (fake as any).workflow.getHandle().signal.mock.calls[0];
    expect(sigCall[0].name).toBe("gateAnswer");
    expect(sigCall[1]).toEqual({ gateId: "g1", optionIndex: 2 });
  });

  it("stopRun signals stop with the turn id to the session workflow", async () => {
    const fake = makeFakeTemporalClient();
    const client = createAgentClient({ temporalClient: fake as any, taskQueue: "x" });
    await client.stopRun("sess_9", "turn_7");

    expect(fake.workflow.getHandle).toHaveBeenCalledWith("session-sess_9");
    const sigCall = (fake as any).workflow.getHandle().signal.mock.calls[0];
    expect(sigCall[0].name).toBe("stop");
    expect(sigCall[1]).toEqual({ turnId: "turn_7" });
  });

  it("endSession cancels the orchestrator handle", async () => {
    const fake = makeFakeTemporalClient();
    const client = createAgentClient({
      temporalClient: fake as any,
      taskQueue: "x",
    });
    await client.startSession("sess_end");
    await client.endSession("sess_end");
    expect((fake as any).workflow.getHandle().cancel).toHaveBeenCalled();
  });

  it("getSessionStage queries the orchestrator's stageQuery", async () => {
    const fake = makeFakeTemporalClient();
    const client = createAgentClient({
      temporalClient: fake as any,
      taskQueue: "x",
    });
    await client.startSession("sess_q");
    await client.getSessionStage("sess_q");
    const qCall = (fake as any).workflow.getHandle().query.mock.calls[0];
    expect(qCall[0].name).toBe("stage");
  });

  it("getRunState queries runState on the run's own workflow", async () => {
    const fake = makeFakeTemporalClient();
    const client = createAgentClient({ temporalClient: fake as any, taskQueue: "x" });
    await client.getRunState("turn_7");
    expect(fake.workflow.getHandle).toHaveBeenCalledWith("turn-turn_7");
    const qCall = (fake as any).workflow.getHandle().query.mock.calls[0];
    expect(qCall[0].name).toBe("runState");
  });

  it("getAttemptOutput queries attemptOutput with the step and attempt", async () => {
    const fake = makeFakeTemporalClient();
    const client = createAgentClient({ temporalClient: fake as any, taskQueue: "x" });
    await client.getAttemptOutput("turn_7", "dev", 2);
    expect(fake.workflow.getHandle).toHaveBeenCalledWith("turn-turn_7");
    const qCall = (fake as any).workflow.getHandle().query.mock.calls[0];
    expect(qCall[0].name).toBe("attemptOutput");
    expect(qCall.slice(1)).toEqual(["dev", 2]);
  });

  it("readCatalogue runs a fresh catalogueWorkflow that times out on its own", async () => {
    const fake = makeFakeTemporalClient();
    const client = createAgentClient({ temporalClient: fake as any, taskQueue: "agent-tasks" });
    await client.readCatalogue();
    await client.readCatalogue();
    const [[type, opts], [, again]] = fake.workflow.execute.mock.calls as any[];
    expect(type).toBe("catalogueWorkflow");
    expect(opts).toMatchObject({ taskQueue: "agent-tasks", workflowExecutionTimeout: "5s" });
    expect(opts.workflowId).toMatch(/^catalogue-/);
    expect(again.workflowId).not.toBe(opts.workflowId);
  });
});
