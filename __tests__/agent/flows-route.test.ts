// GET /api/flows and the `flows` field of /api/info (KTD15): flows other than
// `default` are offered, and started, only once a worker has answered the
// catalogue read, and a failed read takes that back. Only Temporal is faked.
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const CATALOGUE = vi.hoisted(() => ({
  flows: [
    { name: "default", steps: [{ id: "work", role: "worker" }] },
    {
      name: "build-feature",
      version: 2,
      description: "Plan, build and check a feature",
      steps: [
        { id: "plan", role: "planner" },
        { id: "build", role: "worker" },
      ],
    },
  ],
  roles: [
    { name: "planner", mayAsk: true },
    { name: "worker", description: "Writes the code", mayAsk: false },
  ],
}));
const NO_WORKER = vi.hoisted(() => new Error("workflow execution timed out"));

const agent = vi.hoisted(() => ({
  startSession: vi.fn(async (sessionId: string, _opts?: unknown) => `session-${sessionId}`),
  sendUserInput: vi.fn(async () => undefined),
  sendGateAnswer: vi.fn(async () => undefined),
  endSession: vi.fn(async () => undefined),
  getSessionStage: vi.fn(async () => "done"),
  readCatalogue: vi.fn(async (): Promise<unknown> => CATALOGUE),
}));

vi.mock("../../src/agent/agent-client", () => ({ createAgentClient: () => agent }));
vi.mock("../../src/process-discovery", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/process-discovery")>()),
  discoverClaudeProcesses: vi.fn().mockReturnValue([]),
}));
vi.mock("node-pty", () => {
  const { EventEmitter } = require("events");
  function makeMockProcess() {
    const ee = new EventEmitter();
    setImmediate(() => ee.emit("data", "╭\n"));
    return {
      pid: 99998,
      onData: (cb: (data: string) => void) => ee.on("data", cb),
      onExit: (cb: (e: { exitCode: number }) => void) => ee.on("exit", cb),
      write: vi.fn(),
      kill: vi.fn(),
      resize: vi.fn(),
    };
  }
  return { spawn: vi.fn(() => makeMockProcess()) };
});

import { agentRunsFor } from "../../src/db/repositories/agent-runs.repository";
import { StreamerServer } from "../../src/server";

const API_KEY = "tb_test_key_multi_flow_start";

describe("flow catalogue", () => {
  let server: StreamerServer;
  let baseUrl: string;
  let tmpBase: string;
  let browseRoot: string;

  const api = async (path: string, body?: object) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method: body ? "POST" : "GET",
      headers: { Authorization: `Bearer ${API_KEY}`, "content-type": "application/json" },
      ...(body && { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: (await res.json()) as any };
  };

  async function boot(multiAgent: boolean) {
    tmpBase = mkdtempSync(join(tmpdir(), "threadbase-multi-flow-start-"));
    browseRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "threadbase-multi-flow-root-")));
    mkdirSync(join(browseRoot, "app"));
    mkdirSync(join(tmpBase, "projects"), { recursive: true });
    vi.stubEnv("MULTI_AGENT_FLOW", multiAgent ? "true" : "false");
    vi.stubEnv("PROGRESS_HMAC_SECRET", "multi-flow-secret");
    vi.stubEnv("THREADBASE_CONVERSATIONS_DIR", join(tmpBase, "conversations"));
    server = new StreamerServer({
      port: 0,
      apiKey: API_KEY,
      localNoAuth: false,
      verbose: false,
      cacheDir: join(tmpBase, "cache"),
      browseRoot,
      scanProfiles: [{ id: "test", label: "Test", configDir: tmpBase, enabled: true, emoji: "🧪" }],
      scannerPersistent: false,
      codexRoots: [],
      cursorRoots: [],
    });
    (server as any).checkSessionStartRateLimit = () => true;
    await server.listen(0);
    baseUrl = `http://localhost:${server.port}`;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    // Back to answering with CATALOGUE: a test may have made it fail for good.
    agent.readCatalogue.mockReset();
  });

  afterEach(async () => {
    await server.close();
    vi.unstubAllEnvs();
    rmSync(tmpBase, { recursive: true, force: true });
    rmSync(browseRoot, { recursive: true, force: true });
  });

  const flowsField = async () => {
    const info = await api("/api/info");
    return { present: "flows" in info.body, value: info.body.flows };
  };

  it("reports flows false until a catalogue read succeeds, then lists the catalogue", async () => {
    await boot(true);
    expect(await flowsField()).toEqual({ present: true, value: false });

    const res = await api("/api/flows");
    expect(res.status).toBe(200);
    expect(res.body).toEqual(CATALOGUE);
    expect(await flowsField()).toEqual({ present: true, value: true });
  });

  it("has no flows field and no catalogue while multi-agent runs are off", async () => {
    await boot(false);
    expect((await flowsField()).present).toBe(false);
    const res = await api("/api/flows");
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("MULTI_AGENT_DISABLED");
    expect(agent.readCatalogue).not.toHaveBeenCalled();
  });

  it("answers 503 when no worker answers the catalogue read, and keeps flows false", async () => {
    await boot(true);
    agent.readCatalogue.mockRejectedValueOnce(NO_WORKER);
    const res = await api("/api/flows");
    expect(res.status).toBe(503);
    expect(res.body.code).toBe("FLOWS_UNAVAILABLE");
    expect(await flowsField()).toEqual({ present: true, value: false });
  });

  it("refuses a named flow while no worker answers, and starts default without a read", async () => {
    await boot(true);
    agent.readCatalogue.mockRejectedValue(NO_WORKER);

    const named = await api("/api/sessions/start", {
      path: "app",
      flow: "build-feature",
      idempotencyKey: "k-named",
    });
    expect(named.status).toBe(503);
    expect(named.body.code).toBe("FLOWS_UNAVAILABLE");
    expect(agent.startSession).not.toHaveBeenCalled();
    expect(agentRunsFor((server as any).runtimeStore)?.findByRetryKey("k-named")).toBeNull();

    const fallback = await api("/api/sessions/start", { path: "app", flow: "default" });
    expect(fallback.status).toBe(200);
    expect(agent.startSession).toHaveBeenCalledOnce();
    expect(agent.readCatalogue).toHaveBeenCalledOnce();
  });

  it("refuses a flow the catalogue does not list with 400 and writes no row", async () => {
    await boot(true);
    const res = await api("/api/sessions/start", {
      path: "app",
      flow: "no-such-flow",
      idempotencyKey: "k-unknown",
    });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("UNKNOWN_FLOW");
    expect(agent.startSession).not.toHaveBeenCalled();
    expect(agentRunsFor((server as any).runtimeStore)?.findByRetryKey("k-unknown")).toBeNull();
  });

  it("takes flows back to false when a later start's catalogue read fails", async () => {
    await boot(true);
    expect((await api("/api/flows")).status).toBe(200);
    expect((await flowsField()).value).toBe(true);

    agent.readCatalogue.mockRejectedValueOnce(NO_WORKER);
    const res = await api("/api/sessions/start", { path: "app", flow: "build-feature" });
    expect(res.status).toBe(503);
    expect(agent.startSession).not.toHaveBeenCalled();
    expect((await flowsField()).value).toBe(false);
  });

  it("lets a corrected definition reuse a rejected start's retry key", async () => {
    await boot(true);
    const start = (role: string) =>
      api("/api/sessions/start", {
        path: "app",
        definition: { name: "mine", steps: [{ id: "a", role }] },
        idempotencyKey: "k-definition",
      });
    const runs = agentRunsFor((server as any).runtimeStore);
    const rejected = await start("missing");
    expect(rejected.status).toBe(400);
    expect(rejected.body).toMatchObject({
      code: "INVALID_FLOW_DEFINITION",
      faults: [{ path: "steps[0].role", code: "UNKNOWN_ROLE" }],
    });
    expect(runs?.findByRetryKey("k-definition")).toBeNull();
    expect(agent.startSession).not.toHaveBeenCalled();

    expect((await start("worker")).status).toBe(200);
    expect(runs?.findByRetryKey("k-definition")?.flowName).toBe("mine");
    expect(agent.startSession).toHaveBeenCalledOnce();
  });

  it("refuses a submitted definition when the worker cannot answer the catalogue", async () => {
    await boot(true);
    agent.readCatalogue.mockRejectedValueOnce(NO_WORKER);
    const definition = { name: "mine", steps: [{ id: "a", role: "worker" }] };
    const res = await api("/api/sessions/start", {
      path: "app",
      definition,
      idempotencyKey: "k-offline",
    });
    expect(res.status).toBe(503);
    expect(res.body.code).toBe("FLOWS_UNAVAILABLE");
    expect(agentRunsFor((server as any).runtimeStore)?.findByRetryKey("k-offline")).toBeNull();
    expect(agent.startSession).not.toHaveBeenCalled();
  });
});
