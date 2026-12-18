// A start body that names a flow (or carries a definition) makes a multi-agent
// session; one with neither makes a terminal session, whatever
// MULTI_AGENT_FLOW says. Input and stop follow the session, not the flag.
// Only Temporal and node-pty are faked.
import crypto from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn as mockSpawn } from "node-pty";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";

const agent = vi.hoisted(() => ({
  startSession: vi.fn(async (sessionId: string, _opts?: unknown) => `session-${sessionId}`),
  sendUserInput: vi.fn(async () => undefined),
  sendGateAnswer: vi.fn(async () => undefined),
  stopRun: vi.fn(async () => undefined),
  endSession: vi.fn(async () => undefined),
  getSessionStage: vi.fn(async () => "done"),
  readCatalogue: vi.fn(async () => ({
    flows: [{ name: "build-feature", steps: [{ id: "build", role: "worker" }] }],
    roles: [{ name: "worker", mayAsk: false }],
  })),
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

describe("multi-flow start routing", () => {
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

  let seq = 0;
  const progress = async (sessionId: string, turnId: string, fields: object) => {
    const timestamp = Math.floor(Date.now() / 1000);
    const raw = JSON.stringify({
      sessionId,
      turnId,
      eventId: `evt_${++seq}`,
      seq,
      timestamp,
      ...fields,
    });
    const res = await fetch(`${baseUrl}/internal/sessions/${sessionId}/progress`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-timestamp": String(timestamp),
        "x-progress-signature": crypto
          .createHmac("sha256", "multi-flow-secret")
          .update(`${timestamp}.${raw}`)
          .digest("hex"),
      },
      body: raw,
    });
    expect(res.status).toBe(200);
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
  });

  afterEach(async () => {
    await server.close();
    vi.unstubAllEnvs();
    rmSync(tmpBase, { recursive: true, force: true });
    rmSync(browseRoot, { recursive: true, force: true });
  });

  it("runs a terminal session and a multi-agent session side by side", async () => {
    await boot(true);

    const terminal = await api("/api/sessions/start", { path: "app" });
    expect(terminal.status).toBe(200);
    expect(mockSpawn).toHaveBeenCalledOnce();
    expect(agent.startSession).not.toHaveBeenCalled();
    const terminalId: string = terminal.body.session.id;

    const multi = await api("/api/sessions/start", { path: "app", flow: "build-feature" });
    expect(multi.status).toBe(200);
    expect(mockSpawn).toHaveBeenCalledOnce();
    const multiId: string = multi.body.sessionId;
    expect(agent.startSession).toHaveBeenCalledWith(multiId, {
      projectPath: join(browseRoot, "app"),
      flow: "build-feature",
    });
    expect(agentRunsFor((server as any).runtimeStore)?.get(multiId)).toMatchObject({
      flowName: "build-feature",
      status: "started",
    });

    // Input follows the session: the agent session queues a run, the terminal
    // one writes to its PTY.
    const agentInput = await api(`/api/sessions/${multiId}/input`, { text: "hello" });
    expect(agentInput.status).toBe(202);
    expect(agent.sendUserInput).toHaveBeenCalledOnce();
    const ptyInput = await api(`/api/sessions/${terminalId}/input`, { input: "hello" });
    expect(ptyInput.status).toBe(200);
    expect(agent.sendUserInput).toHaveBeenCalledOnce();

    // So does cancel: the terminal session gets its interrupt, the run its stop.
    expect((await api(`/api/sessions/${terminalId}/cancel`, {})).status).toBe(200);
    expect(mockSpawn.mock.results[0].value.kill).toHaveBeenCalledWith("SIGINT");
    expect(agent.stopRun).not.toHaveBeenCalled();
    expect((await api(`/api/sessions/${multiId}/cancel`, {})).status).toBe(200);
    expect(agent.stopRun).toHaveBeenCalledOnce();

    // So does stop.
    const stopped = await api(`/api/sessions/${multiId}/stop`, {});
    expect(stopped.body.event).toBe("stopped");
    expect(agent.endSession).toHaveBeenCalledWith(multiId);
    // A PTY stop streams progress lines, so only its effect is checked.
    await fetch(`${baseUrl}/api/sessions/${terminalId}/stop`, {
      method: "POST",
      headers: { Authorization: `Bearer ${API_KEY}` },
    }).then((r) => r.text());
    expect(agent.endSession).toHaveBeenCalledOnce();
  });

  it("relays a run's flow, step and ending to the session, its row and a late subscriber", async () => {
    await boot(true);
    const id: string = (await api("/api/sessions/start", { path: "app", flow: "build-feature" }))
      .body.sessionId;
    const turnId: string = (await api(`/api/sessions/${id}/input`, { text: "hello" })).body.turnId;
    const flow = { name: "build-feature" };
    const step = { id: "ship", label: "Ship it?", kind: "decision", position: 2, attempt: 1 };

    await progress(id, turnId, {
      type: "gate_open",
      flow,
      step,
      payload: { gateId: "g1", prompt: "Ship?", options: ["Yes", "No"], intent: "decision" },
    });
    const ws = new WebSocket(`ws://localhost:${server.port}/ws?key=${API_KEY}`);
    const frames: any[] = [];
    ws.on("message", (data) => frames.push(JSON.parse(data.toString())));
    await new Promise<void>((r) => ws.on("open", () => r()));
    ws.send(JSON.stringify({ type: "subscribe_session", sessionId: id }));
    await vi.waitFor(() => expect(frames.some((f) => f.type === "permission")).toBe(true));
    ws.close();
    expect(frames.find((f) => f.type === "permission")).toMatchObject({ gateId: "g1", flow, step });

    await progress(id, turnId, {
      type: "agent_output",
      stage: "done",
      ending: "stopped",
      flow,
      payload: { content: "Stopped before it started." },
    });
    expect(agentRunsFor((server as any).runtimeStore)?.get(id)).toMatchObject({
      latestTurnId: turnId,
      latestEnding: "stopped",
    });
    const read = (await api(`/api/sessions/${id}`)).body;
    expect(read).toMatchObject({ currentTurnId: null, flow, step, ending: "stopped" });
  });

  it("stops a run that never reported and keeps the session open for the next message", async () => {
    await boot(true);
    const id: string = (await api("/api/sessions/start", { path: "app", flow: "build-feature" }))
      .body.sessionId;
    const turnId: string = (await api(`/api/sessions/${id}/input`, { text: "hello" })).body.turnId;

    const cancelled = await api(`/api/sessions/${id}/cancel`, {});
    expect(cancelled).toMatchObject({ status: 200, body: { ok: true } });
    expect(agent.stopRun).toHaveBeenCalledWith(id, turnId);
    expect(agentRunsFor((server as any).runtimeStore)?.get(id)).toMatchObject({
      latestEnding: "stopped",
    });
    expect((await api(`/api/sessions/${id}`)).body).toMatchObject({
      currentTurnId: null,
      ending: "stopped",
    });

    // The worker's own end of that run arrives late and is dropped.
    await progress(id, turnId, {
      type: "agent_output",
      stage: "done",
      ending: "finished",
      payload: { content: "late" },
    });
    expect((await api(`/api/sessions/${id}`)).body).toMatchObject({ ending: "stopped" });

    const next = await api(`/api/sessions/${id}/input`, { text: "again" });
    expect(next.status).toBe(202);
    expect(next.body.turnId).not.toBe(turnId);
  });

  it("refuses a flow with MULTI_AGENT_DISABLED when multi-agent runs are off", async () => {
    await boot(false);
    const res = await api("/api/sessions/start", { path: "app", flow: "build-feature" });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("MULTI_AGENT_DISABLED");
    expect(mockSpawn).not.toHaveBeenCalled();
  });
});
