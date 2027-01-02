import { existsSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { handleStartAgentSession } from "../../src/agent/handle-start-agent-session";
import type { AgentRun } from "../../src/db/repositories/agent-runs.repository";
import type { ManagedSession } from "../../src/types";

vi.mock("node:fs", () => ({
  existsSync: vi.fn(),
}));

function makeDeps() {
  const sessions = new Map<string, ManagedSession>();
  const sessionStore = {
    sessions,
    addManaged: vi.fn((s: ManagedSession) => void sessions.set(s.id, s)),
    initAgentSession: vi.fn(),
    removeManaged: vi.fn((id: string) => sessions.delete(id)),
    getManaged: vi.fn((id: string) => sessions.get(id) ?? null),
  };
  const agentClient = {
    startSession: vi.fn(async (sessionId: string, _opts?: unknown) => sessionId),
  };
  const conversationsDir = "/tmp/test-conversations";
  const agentConfig = {
    enabled: true,
    dedupe: { perSessionCapacity: 64 },
    payload: { limitBytes: 1_000_000, trajectoryLogBytes: 900_000, trajectoryLogTurns: 1_000 },
  };
  const resolveProjectPath = vi.fn(async (path: string) => {
    if (path.includes("..")) throw new Error("Path outside browse root");
    return `/browse/${path}`;
  });
  // An in-memory stand-in with the repository's contract: insert is false on a taken key.
  const rows = new Map<string, AgentRun>();
  const agentRuns = {
    rows,
    insert: vi.fn((run: AgentRun) => {
      if (run.retryKey && [...rows.values()].some((r) => r.retryKey === run.retryKey)) {
        return false;
      }
      rows.set(run.sessionId, run);
      return true;
    }),
    findByRetryKey: vi.fn(
      (key: string) => [...rows.values()].find((r) => r.retryKey === key) ?? null,
    ),
    remove: vi.fn((id: string) => void rows.delete(id)),
    get: vi.fn((id: string) => rows.get(id) ?? null),
    survivingLatestForConversation: vi.fn((): AgentRun | null => null),
  };
  const conversationWriter = {
    appendUserTurn: vi.fn(async () => undefined),
    readTurns: vi.fn(async () => []),
  };
  const flowCatalogue = {
    read: vi.fn(async () => ({
      flows: ["default", "build-feature", "fix-website"].map((name) => ({ name, steps: [] })),
      roles: [{ name: "coder", mayAsk: false }],
    })),
  };
  return {
    sessionStore,
    agentClient,
    flowCatalogue,
    conversationsDir,
    agentConfig,
    resolveProjectPath,
    agentRuns,
    conversationWriter,
  };
}

describe("handleStartAgentSession", () => {
  it("creates a fresh session when body is empty", async () => {
    const deps = makeDeps();
    const result = await handleStartAgentSession({ flow: "default" }, deps as any);
    expect(result.status).toBe(200);
    expect(result.body.sessionId).toBeTruthy();
    expect(result.body.conversationId).toBe(result.body.sessionId);
    expect(result.body.status).toBe("running");
    expect(deps.sessionStore.addManaged).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "running",
        // Multi-agent marker: defined (null between turns). PTY sessions leave
        // it undefined, which is what managedToResponse uses to tell them apart.
        currentTurnId: null,
      }),
    );
    expect(deps.sessionStore.initAgentSession).toHaveBeenCalledOnce();
    expect(deps.agentClient.startSession).toHaveBeenCalledWith(result.body.sessionId, {
      flow: "default",
    });
  });

  it("resumes when body has conversationId and JSONL exists", async () => {
    const deps = makeDeps();
    (existsSync as ReturnType<typeof vi.fn>).mockReturnValue(true);
    const result = await handleStartAgentSession(
      { flow: "default", conversationId: "conv_old" },
      deps as any,
    );
    expect(result.status).toBe(200);
    expect(result.body.conversationId).toBe("conv_old");
    expect(result.body.sessionId).not.toBe("conv_old");
    expect(deps.sessionStore.addManaged).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: "conv_old" }),
    );
  });

  it("returns 404 CONVERSATION_NOT_FOUND when resume target JSONL is missing", async () => {
    const deps = makeDeps();
    (existsSync as ReturnType<typeof vi.fn>).mockReturnValue(false);
    const result = await handleStartAgentSession(
      { flow: "default", conversationId: "conv_missing" },
      deps as any,
    );
    expect(result.status).toBe(404);
    expect(result.body.code).toBe("CONVERSATION_NOT_FOUND");
    expect(deps.agentClient.startSession).not.toHaveBeenCalled();
  });

  it("resolves body path and passes it to the session and the workflow", async () => {
    const deps = makeDeps();
    const result = await handleStartAgentSession({ flow: "default", path: "repo" }, deps as any);
    expect(result.status).toBe(200);
    expect(deps.resolveProjectPath).toHaveBeenCalledWith("repo");
    expect(deps.sessionStore.addManaged).toHaveBeenCalledWith(
      expect.objectContaining({ projectPath: "/browse/repo" }),
    );
    expect(deps.agentClient.startSession).toHaveBeenCalledWith(result.body.sessionId, {
      projectPath: "/browse/repo",
      flow: "default",
    });
  });

  it("accepts a path together with a conversationId", async () => {
    const deps = makeDeps();
    (existsSync as ReturnType<typeof vi.fn>).mockReturnValue(true);
    const result = await handleStartAgentSession(
      { flow: "default", conversationId: "conv_old", path: "repo" },
      deps as any,
    );
    expect(result.status).toBe(200);
    expect(result.body.conversationId).toBe("conv_old");
    expect(deps.agentClient.startSession).toHaveBeenCalledWith(result.body.sessionId, {
      projectPath: "/browse/repo",
      flow: "default",
    });
  });

  it("returns 400 INVALID_BODY when the path is not allowed, without starting a session", async () => {
    const deps = makeDeps();
    const result = await handleStartAgentSession({ flow: "default", path: "../etc" }, deps as any);
    expect(result.status).toBe(400);
    expect(result.body.code).toBe("INVALID_BODY");
    expect(result.body.error).toBe("Path outside browse root");
    expect(deps.sessionStore.addManaged).not.toHaveBeenCalled();
    expect(deps.agentClient.startSession).not.toHaveBeenCalled();
  });

  it("returns the session id as `id` too, which the mobile app routes by", async () => {
    const result = await handleStartAgentSession({ flow: "default" }, makeDeps() as any);
    expect(result.body.id).toBe(result.body.sessionId);
  });

  it("resolves an empty path to the browse root", async () => {
    const deps = makeDeps();
    const result = await handleStartAgentSession(
      { flow: "default", path: "", projectName: "~" },
      deps as any,
    );
    expect(result.status).toBe(200);
    expect(deps.resolveProjectPath).toHaveBeenCalledWith("");
  });

  it.each([[{ flow: "default", path: 3 }], [{ flow: "default", conversationId: "" }]])(
    "returns 400 INVALID_BODY for %j",
    async (body) => {
      const deps = makeDeps();
      const result = await handleStartAgentSession(body as any, deps as any);
      expect(result.status).toBe(400);
      expect(result.body.code).toBe("INVALID_BODY");
      expect(deps.resolveProjectPath).not.toHaveBeenCalled();
    },
  );

  it("accepts the extra fields the mobile app always sends", async () => {
    const deps = makeDeps();
    const body = {
      flow: "default",
      path: "repo",
      projectName: "repo",
      provider: "codex",
      additionalPaths: ["x"],
    };
    const result = await handleStartAgentSession(body, deps as any);
    expect(result.status).toBe(200);
    expect(deps.resolveProjectPath).toHaveBeenCalledWith("repo");
  });

  it("returns 400 INVALID_BODY when body has unknown shape", async () => {
    const deps = makeDeps();
    const result = await handleStartAgentSession(
      { flow: "default", randomField: "x" } as any,
      deps as any,
    );
    expect(result.status).toBe(400);
    expect(result.body.code).toBe("INVALID_BODY");
  });

  it("returns 503 TEMPORAL_UNAVAILABLE and keeps no session or run when startSession throws", async () => {
    const deps = makeDeps();
    deps.agentClient.startSession.mockRejectedValueOnce(new Error("connect failed"));
    const result = await handleStartAgentSession(
      { flow: "default", idempotencyKey: "k1" },
      deps as any,
    );
    expect(result.status).toBe(503);
    expect(result.body.code).toBe("TEMPORAL_UNAVAILABLE");
    expect(deps.sessionStore.addManaged).toHaveBeenCalledOnce();
    expect(deps.sessionStore.sessions.size).toBe(0);
    expect(deps.agentRuns.rows.size).toBe(0);
    // The key is free again, so a retry starts the session.
    expect(
      (await handleStartAgentSession({ flow: "default", idempotencyKey: "k1" }, deps as any))
        .status,
    ).toBe(200);
  });

  it("starts the named flow and records the run before the workflow starts", async () => {
    const deps = makeDeps();
    deps.agentClient.startSession.mockImplementationOnce(async (sessionId: string) => {
      // The row is written before Temporal is called.
      expect(deps.agentRuns.rows.get(sessionId)).toBeDefined();
      return sessionId;
    });
    const result = await handleStartAgentSession(
      { flow: "build-feature", path: "repo" },
      deps as any,
    );
    expect(result.status).toBe(200);
    const sessionId = result.body.sessionId as string;
    expect(deps.agentClient.startSession).toHaveBeenCalledWith(sessionId, {
      projectPath: "/browse/repo",
      flow: "build-feature",
    });
    expect(deps.agentRuns.rows.get(sessionId)).toMatchObject({
      sessionId,
      conversationId: sessionId,
      projectPath: "/browse/repo",
      flowName: "build-feature",
      workflowId: `session-${sessionId}`,
      retryKey: null,
      status: "started",
    });
  });

  it("passes a submitted definition to the workflow in place of a flow name", async () => {
    const deps = makeDeps();
    const definition = { name: "mine", steps: [{ id: "a", role: "coder" }] };
    const result = await handleStartAgentSession({ definition }, deps as any);
    expect(result.status).toBe(200);
    expect(deps.agentClient.startSession).toHaveBeenCalledWith(result.body.sessionId, {
      definition,
    });
    expect(deps.agentRuns.rows.get(result.body.sessionId as string)).toMatchObject({
      flowName: "mine",
    });
  });

  it("returns every submitted flow fault before recording or starting a session", async () => {
    const deps = makeDeps();
    const definition = {
      name: "mine",
      steps: [
        { id: "a", role: "missing", tools: ["shell"] },
        {
          id: "b",
          question: "Proceed?",
          options: [
            { label: "Go", action: "continue" },
            { label: "No", action: "stop" },
          ],
          timeout: 20,
          onTimeout: "stop",
        },
      ],
    };
    const result = await handleStartAgentSession({ definition }, deps as any);
    expect(result.status).toBe(400);
    expect(result.body.code).toBe("INVALID_FLOW_DEFINITION");
    expect(result.body.faults).toEqual([
      { path: "steps[0].tools", code: "UNKNOWN_FIELD", message: expect.any(String) },
      { path: "steps[0].role", code: "UNKNOWN_ROLE", message: expect.any(String) },
      { path: "steps[1].timeout", code: "NOT_ALLOWED_WHEN_SUBMITTED", message: expect.any(String) },
      {
        path: "steps[1].onTimeout",
        code: "NOT_ALLOWED_WHEN_SUBMITTED",
        message: expect.any(String),
      },
    ]);
    expect(deps.agentRuns.insert).not.toHaveBeenCalled();
    expect(deps.sessionStore.addManaged).not.toHaveBeenCalled();
    expect(deps.agentClient.startSession).not.toHaveBeenCalled();
  });

  it("preserves unknown JSON keys for the shared validator", async () => {
    const deps = makeDeps();
    const definition = JSON.parse(
      '{"name":"mine","steps":[{"id":"a","role":"coder"}],"__proto__":{}}',
    );
    const result = await handleStartAgentSession({ definition }, deps as any);
    expect(result.status).toBe(400);
    expect(result.body.faults).toMatchObject([{ path: "__proto__", code: "UNKNOWN_FIELD" }]);
  });

  it.each([
    [{}],
    [{ flow: "" }],
    [{ flow: "default", definition: { name: "x", steps: [] } }],
    [{ definition: "not an object" }],
    [{ flow: "default", message: "" }],
    [{ flow: "default", idempotencyKey: "" }],
    [{ flow: "default", idempotencyKey: "k".repeat(201) }],
  ])("returns 400 INVALID_BODY for %j", async (body) => {
    const deps = makeDeps();
    const result = await handleStartAgentSession(body, deps as any);
    expect(result.status).toBe(400);
    expect(result.body.code).toBe("INVALID_BODY");
    expect(deps.agentClient.startSession).not.toHaveBeenCalled();
  });

  it("refuses a flow with MULTI_AGENT_DISABLED when multi-agent runs are off", async () => {
    const deps = makeDeps();
    const result = await handleStartAgentSession({ flow: "default" }, {
      ...deps,
      agentClient: null,
    } as any);
    expect(result.status).toBe(400);
    expect(result.body.code).toBe("MULTI_AGENT_DISABLED");
    expect(deps.sessionStore.addManaged).not.toHaveBeenCalled();
  });

  it("returns the first session for a repeated retry key and starts one workflow", async () => {
    const deps = makeDeps();
    const body = { flow: "build-feature", path: "repo", message: "go", idempotencyKey: "k1" };
    const first = await handleStartAgentSession(body, deps as any);
    const second = await handleStartAgentSession({ ...body }, deps as any);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body.sessionId).toBe(first.body.sessionId);
    expect(second.body.conversationId).toBe(first.body.conversationId);
    expect(deps.agentClient.startSession).toHaveBeenCalledOnce();
    expect(deps.sessionStore.addManaged).toHaveBeenCalledOnce();
  });

  it.each([
    ["project", { path: "other" }],
    ["message", { message: "something else" }],
    ["flow", { flow: "fix-website" }],
  ])("refuses a repeated retry key with another %s", async (_what, change) => {
    const deps = makeDeps();
    const body = { flow: "build-feature", path: "repo", message: "go", idempotencyKey: "k1" };
    await handleStartAgentSession(body, deps as any);
    const result = await handleStartAgentSession({ ...body, ...change }, deps as any);
    expect(result.status).toBe(409);
    expect(result.body.code).toBe("IDEMPOTENCY_KEY_CONFLICT");
    expect(deps.agentClient.startSession).toHaveBeenCalledOnce();
  });

  it("sends the first message with the start, as the first run", async () => {
    const deps = makeDeps();
    const result = await handleStartAgentSession(
      { flow: "build-feature", message: "build a login page" },
      deps as any,
    );
    expect(result.status).toBe(200);
    const sessionId = result.body.sessionId as string;
    const turnId = result.body.turnId as string;
    expect(turnId).toBeTruthy();
    expect(deps.agentClient.startSession).toHaveBeenCalledOnce();
    expect(deps.agentClient.startSession).toHaveBeenCalledWith(sessionId, {
      flow: "build-feature",
      firstInput: { turnId, prompt: "build a login page", conversationHistory: [] },
    });
    const session = deps.sessionStore.sessions.get(sessionId);
    expect(session).toMatchObject({ currentTurnId: turnId, promptCount: 1, status: "running" });
    expect(deps.conversationWriter.appendUserTurn).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId, turnId, content: "build a login page" }),
    );
  });

  it("starts with an open turn lock of null when no message is sent", async () => {
    const deps = makeDeps();
    const result = await handleStartAgentSession({ flow: "default" }, deps as any);
    expect(result.body.turnId).toBeUndefined();
    expect(deps.sessionStore.sessions.get(result.body.sessionId as string)).toMatchObject({
      currentTurnId: null,
      promptCount: 0,
    });
    expect(deps.conversationWriter.appendUserTurn).not.toHaveBeenCalled();
  });

  it("refuses a first message over the payload limit with 413 and starts nothing", async () => {
    const deps = makeDeps();
    deps.agentConfig.payload.limitBytes = 100;
    const result = await handleStartAgentSession(
      { flow: "default", message: "x".repeat(500) },
      deps as any,
    );
    expect(result.status).toBe(413);
    expect(result.body.code).toBe("SESSION_HISTORY_FULL");
    expect(deps.agentClient.startSession).not.toHaveBeenCalled();
    expect(deps.sessionStore.sessions.size).toBe(0);
  });
});
