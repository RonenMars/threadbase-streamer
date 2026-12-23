import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentRunsFor, REQUEST_TTL_MS } from "../../src/db/repositories/agent-runs.repository";
import { createMcpServer } from "../../src/mcp";
import { StreamerServer } from "../../src/server";

const agent = vi.hoisted(() => ({
  startSession: vi.fn(async (id: string, _opts: unknown) => id),
  readCatalogue: vi.fn(async () => ({
    flows: [{ name: "build", steps: [{ id: "a", role: "worker" }] }],
    roles: [{ name: "worker", mayAsk: false }],
  })),
}));
vi.mock("../../src/agent/agent-client", () => ({ createAgentClient: () => agent }));
const key = "tb_test_run_requests";
const request = {
  projectPath: "private-project",
  flow: "build",
  message: "private first message",
  idempotencyKey: "first",
};
const definition = {
  name: "private-flow",
  steps: [{ id: "a", role: "worker", instructions: "private instructions" }],
};
const submitted = {
  projectPath: request.projectPath,
  definition,
  message: request.message,
  idempotencyKey: "inline",
};

describe("run request approval", () => {
  let server: StreamerServer;
  let root: string;
  let device: string;
  let reader: string;
  const push = vi.fn(async (_message: any, _opts: unknown) => ({ attempted: 1 }));
  const changes: unknown[] = [];
  const runs = () => {
    const repo = agentRunsFor((server as any).runtimeStore);
    if (!repo) throw new Error("Missing agent runs repository");
    return repo;
  };
  async function api(path: string, body?: object, token = key) {
    const res = await fetch(`http://localhost:${server.port}/api/${path}`, {
      method: body ? "POST" : "GET",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      ...(body && { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: (await res.json()) as any };
  }
  const create = (body: object = request) => api("run-requests", body);
  const read = (id: string) => api(`run-requests/${id}`);
  const answer = (id: string, choice = "approve", token = device) =>
    api(`run-requests/${id}/answer`, { answer: choice }, token);

  async function boot() {
    server = new StreamerServer({
      port: 0,
      apiKey: key,
      localNoAuth: false,
      verbose: false,
      runtimeDbPath: join(root, "runtime.db"),
      cacheDir: join(root, "cache"),
      browseRoot: root,
      scanProfiles: [{ id: "test", label: "Test", configDir: root, enabled: true, emoji: "🧪" }],
      scannerPersistent: false,
      codexRoots: [],
      cursorRoots: [],
    });
    await server.listen(0);
    const internal = server as any;
    device = internal.devicesRepo.register({ publicKey: "full" }).deviceToken;
    reader = internal.devicesRepo.register({ publicKey: "read", preset: "read-only" }).deviceToken;
    internal.expoPushSender = { send: push };
    vi.spyOn(internal.wsHub, "broadcast").mockImplementation((msg: any) => {
      if (msg.type === "run_request_changed") changes.push(msg);
    });
  }
  beforeEach(async () => {
    vi.clearAllMocks();
    changes.length = 0;
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "tb-run-requests-")));
    mkdirSync(join(root, request.projectPath));
    mkdirSync(join(root, "projects"));
    vi.stubEnv("MULTI_AGENT_FLOW", "true");
    vi.stubEnv("PROGRESS_HMAC_SECRET", "run-requests-secret");
    vi.stubEnv("THREADBASE_CONVERSATIONS_DIR", join(root, "conversations"));
    await boot();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await server.close();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it("requests a run through MCP and observes the paired phone's refusal over HTTP", async () => {
    const mcp = createMcpServer({
      baseUrl: `http://localhost:${server.port}`,
      apiKey: key,
      fetchFn: fetch,
    });
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "request-test", version: "0" });
    await mcp.connect(serverSide);
    await client.connect(clientSide);
    try {
      const call = async (name: string, args: Record<string, unknown>) => {
        const result = await client.callTool({ name, arguments: args });
        expect(result.isError).toBeFalsy();
        return JSON.parse((result.content as { text: string }[])[0].text);
      };
      expect((await call("list_flows", {})).roles[0].name).toBe("worker");
      const invalid = await client.callTool({
        name: "start_run",
        arguments: { ...submitted, definition: { ...definition, ["__proto__"]: {} } },
      });
      expect(invalid.isError).toBe(true);
      expect(JSON.parse((invalid.content as { text: string }[])[0].text)).toMatchObject({
        code: "INVALID_FLOW_DEFINITION",
        faults: [{ path: "__proto__", code: "UNKNOWN_FIELD" }],
      });
      expect(push).not.toHaveBeenCalled();
      const pending = await call("start_run", submitted);
      expect(pending.status).toBe("awaiting_approval");
      expect(await call("start_run", submitted)).toEqual(pending);
      expect(push).toHaveBeenCalledOnce();
      await answer(pending.requestId, "refuse");
      expect(await call("get_run", { requestId: pending.requestId })).toMatchObject({
        status: "refused",
      });
      expect(agent.startSession).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await mcp.close();
    }
  });

  it("requires a driving device, starts exactly what was shown, and clears the payload", async () => {
    const { body: pending } = await create(submitted);
    const id = pending.requestId;
    expect(pending).toMatchObject({
      status: "awaiting_approval",
      projectPath: join(root, request.projectPath),
      message: request.message,
      definition: { steps: [{ ...definition.steps[0], kind: "agent" }] },
    });
    expect(pending.sessionId).toBeUndefined();
    expect((await api(`run-requests/${id}`, undefined, reader)).body).toEqual(pending);
    expect((await answer(id, "approve", key)).status).toBe(403);
    expect(await answer(id, "refuse", reader)).toMatchObject({
      status: 403,
      body: { code: "MISSING_CAPABILITY" },
    });
    expect(
      (
        await api(
          `run-requests/${id}/answer`,
          { answer: "approve", message: "replacement" },
          device,
        )
      ).status,
    ).toBe(400);
    expect((await read(id)).body).toEqual(pending);
    expect(agent.startSession).not.toHaveBeenCalled();
    const reserved = runs().getRequest(id)?.sessionId;
    const { body: started } = await answer(id);
    expect(started).toMatchObject({ status: "started", requestId: id, sessionId: reserved });
    expect(agent.startSession).toHaveBeenCalledWith(reserved, {
      projectPath: pending.projectPath,
      definition,
      firstInput: expect.objectContaining({ prompt: pending.message }),
    });
    expect(runs().getRequest(id)).toMatchObject({ firstMessage: null, definition: null });
    expect((await create(submitted)).body).toEqual(started);
    expect((await answer(id)).body).toEqual(started);
    expect(agent.startSession).toHaveBeenCalledOnce();
  });

  it("deduplicates concurrent requests and uses only fixed localized push copy", async () => {
    const [a, b] = await Promise.all([create(submitted), create(submitted)]);
    expect(a.body).toEqual(b.body);
    expect(changes).toEqual([{ type: "run_request_changed", requestId: a.body.requestId }]);
    expect(push).toHaveBeenCalledOnce();
    const [render, opts] = push.mock.calls[0];
    expect(opts).toEqual({ event: "waitingInput" });
    const english = render("en", "ios", new Set());
    expect(english.data).toEqual({ kind: "run_request", requestId: a.body.requestId });
    for (const lang of ["he", "ar", "ru"]) {
      const localized = render(lang, "android", new Set());
      expect(localized.body).not.toEqual(english.body);
      expect(JSON.stringify(localized)).not.toContain("private");
    }
    expect(JSON.stringify(english)).not.toContain("private");
    expect((await create({ ...submitted, message: "different" })).body.code).toBe(
      "IDEMPOTENCY_KEY_CONFLICT",
    );
    expect(
      (
        await api("sessions/start", {
          path: submitted.projectPath,
          definition,
          message: submitted.message,
          idempotencyKey: submitted.idempotencyKey,
        })
      ).status,
    ).toBe(409);
    expect(agent.startSession).not.toHaveBeenCalled();
  });

  it("retains refusals, lists oldest first and expires after 30 minutes across restart", async () => {
    const a = (await create()).body;
    const b = (await create(submitted)).body;
    expect((await api("run-requests", undefined, reader)).body.requests).toEqual([a, b]);
    expect((await answer(a.requestId, "refuse")).body.status).toBe("refused");
    expect((await create()).body.status).toBe("refused");
    expect(runs().getRequest(a.requestId)?.firstMessage).toBeNull();
    await server.close();
    await boot();
    expect((await read(b.requestId)).body).toEqual(b);
    expect(runs().getRequest(b.requestId)?.createdAt).toBe(b.expiresAt - REQUEST_TTL_MS);
    vi.spyOn(Date, "now").mockReturnValue(b.expiresAt);
    expect((await answer(b.requestId)).body.status).toBe("expired");
    expect((await create(submitted)).body.status).toBe("expired");
    expect((await api("run-requests")).body.requests).toEqual([]);
    expect(runs().getRequest(b.requestId)).toMatchObject({ firstMessage: null, definition: null });
    expect(agent.startSession).not.toHaveBeenCalled();
  });

  it("applies start limits and validation before persisting or notifying", async () => {
    const limit = vi.spyOn(server as any, "checkSessionStartRateLimit").mockReturnValueOnce(false);
    expect((await create()).status).toBe(429);
    expect(limit).toHaveBeenCalledOnce();
    expect(
      (await create({ ...submitted, definition: { ...definition, tools: [] } })).body.code,
    ).toBe("INVALID_FLOW_DEFINITION");
    expect((await create({ ...request, idempotencyKey: undefined })).status).toBe(400);
    expect((await api("run-requests", request, reader)).status).toBe(403);
    expect(runs().pendingRequests()).toEqual([]);
    expect(changes).toEqual([]);
    expect(push).not.toHaveBeenCalled();
    expect(agent.startSession).not.toHaveBeenCalled();
  });

  it("starts a named flow once when two phones approve concurrently", async () => {
    const id = (await create()).body.requestId;
    const answers = await Promise.all([answer(id), answer(id)]);
    expect(answers[0].body).toMatchObject({ status: "started", sessionId: expect.any(String) });
    expect(answers[0].body).toEqual(answers[1].body);
    expect(agent.startSession).toHaveBeenCalledOnce();
    expect(agent.startSession).toHaveBeenCalledWith(
      answers[0].body.sessionId,
      expect.objectContaining({ flow: "build" }),
    );
  });

  it("does not start if a second answer refuses while the approval checks the worker", async () => {
    const id = (await create()).body.requestId;
    const catalogue = await agent.readCatalogue();
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    agent.readCatalogue.mockImplementationOnce(async () => {
      await wait;
      return catalogue;
    });
    const approval = answer(id);
    await vi.waitFor(() => expect(agent.readCatalogue).toHaveBeenCalledTimes(3));
    const refused = await answer(id, "refuse");
    release();
    expect(refused.body.status).toBe("refused");
    expect((await approval).body).toEqual(refused.body);
    expect(agent.startSession).not.toHaveBeenCalled();
  });

  it.each(["FLOWS_UNAVAILABLE", "TEMPORAL_UNAVAILABLE"])(
    "retains a failed approval after %s",
    async (code) => {
      const id = (await create()).body.requestId;
      if (code === "FLOWS_UNAVAILABLE")
        agent.readCatalogue.mockRejectedValueOnce(new Error("offline"));
      else agent.startSession.mockRejectedValueOnce(new Error("unavailable"));
      const result = await answer(id);
      expect(result.body).toMatchObject({
        status: "failed_to_start",
        code,
        reason: expect.any(String),
      });
      expect((await create()).body).toEqual(result.body);
      expect(runs().getRequest(id)?.firstMessage).toBeNull();
      expect(runs().listOpen()).toEqual([]);
    },
  );
});
