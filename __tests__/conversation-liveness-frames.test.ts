import { vi } from "vitest";

vi.mock("../src/process-discovery", () => ({
  discoverClaudeProcesses: vi.fn().mockResolvedValue([]),
}));

import { discoverClaudeProcesses } from "../src/process-discovery";
import { StreamerServer } from "../src/server";
import type { DiscoveredProcess } from "../src/types";

const CONV = "11111111-2222-4333-8444-555555555555";

function proc(conversationId: string): DiscoveredProcess {
  return {
    pid: 4242,
    provider: "claude-code",
    conversationId,
    projectPath: "/tmp/p",
    projectName: "p",
    startedAt: new Date(),
  } as DiscoveredProcess;
}

describe("conversation liveness transitions", () => {
  let server: StreamerServer;
  let broadcast: ReturnType<typeof vi.spyOn>;

  const sweep = async (found: DiscoveredProcess[]) => {
    vi.mocked(discoverClaudeProcesses).mockResolvedValue(found);
    (server as any).discoveryCache = null;
    await (server as any).sessionHandlers.refreshDiscovery();
  };
  const liveness = () =>
    broadcast.mock.calls
      .map(([m]) => m as { type: string; conversationId?: string; processLiveness?: string })
      .filter((m) => m.type === "conversation_updated");

  beforeEach(async () => {
    server = new StreamerServer({ port: 0, apiKey: "tb_test_liveness", localNoAuth: false });
    await server.listen(0, { awaitReady: true });
    broadcast = vi.spyOn((server as any).wsHub, "broadcast");
    broadcast.mockClear();
  });

  afterEach(async () => {
    await server.close();
  });

  it("stays quiet on the first sweep, which has nothing to compare against", async () => {
    await sweep([proc(CONV)]);
    expect(liveness()).toEqual([]);
  });

  it("announces a conversation whose process appeared", async () => {
    await sweep([]);
    await sweep([proc(CONV)]);
    expect(liveness()).toEqual([
      expect.objectContaining({ conversationId: CONV, processLiveness: "alive" }),
    ]);
  });

  it("announces a conversation whose process vanished", async () => {
    await sweep([proc(CONV)]);
    await sweep([]);
    expect(liveness()).toEqual([
      expect.objectContaining({ conversationId: CONV, processLiveness: "gone" }),
    ]);
  });

  it("stays quiet while the same process keeps running", async () => {
    await sweep([proc(CONV)]);
    await sweep([proc(CONV)]);
    expect(liveness()).toEqual([]);
  });
});

describe("external turn transitions", () => {
  let server: StreamerServer;
  let broadcast: ReturnType<typeof vi.spyOn>;

  const T0 = new Date("2026-01-01T10:00:00.000Z");
  const T1 = new Date("2026-01-01T10:00:15.000Z");
  type Turn = DiscoveredProcess["turnState"];

  const sweep = async (...turns: Turn[]) => {
    vi.mocked(discoverClaudeProcesses).mockResolvedValue(
      turns.map((turnState, i) => ({ ...proc(CONV), pid: 4242 + i, turnState })),
    );
    (server as any).discoveryCache = null;
    await (server as any).sessionHandlers.refreshDiscovery();
  };
  const frames = () =>
    broadcast.mock.calls
      .map(([m]) => m as { type: string })
      .filter((m) => m.type === "external_turn_changed");

  beforeEach(async () => {
    server = new StreamerServer({ port: 0, apiKey: "tb_test_ext_turn", localNoAuth: false });
    await server.listen(0, { awaitReady: true });
    broadcast = vi.spyOn((server as any).wsHub, "broadcast");
    broadcast.mockClear();
  });

  afterEach(async () => {
    await server.close();
  });

  it("pushes the new state, in the shape the session row carries", async () => {
    await sweep({ state: "busy", updatedAt: T0 });
    await sweep({ state: "idle", updatedAt: T1 });
    const externalTurn = {
      state: "idle",
      updatedAt: T1.toISOString(),
      source: "claude-registry",
      confidence: "inferred",
    };
    expect(frames()).toEqual([
      { type: "external_turn_changed", conversationId: CONV, externalTurn },
    ]);
    expect((server as any).sessionStore.get(CONV, new Set()).externalTurn).toEqual(externalTurn);
  });

  it("stays quiet on the first sweep and while nothing changes", async () => {
    await sweep({ state: "busy", updatedAt: T0 });
    await sweep({ state: "busy", updatedAt: T0 });
    expect(frames()).toEqual([]);
  });

  it("leaves a process that appeared or exited to the liveness frame", async () => {
    await sweep();
    await sweep({ state: "busy", updatedAt: T0 });
    await sweep();
    expect(frames()).toEqual([]);
  });

  it("pushes null when the evidence is lost, and the state when it comes back", async () => {
    await sweep({ state: "busy", updatedAt: T0 });
    await sweep(undefined);
    await sweep({ state: "busy", updatedAt: T0 });
    expect(frames()).toEqual([
      expect.objectContaining({ externalTurn: null }),
      expect.objectContaining({ externalTurn: expect.objectContaining({ state: "busy" }) }),
    ]);
  });

  it("pushes a turn that ended and another that started between two sweeps", async () => {
    await sweep({ state: "busy", updatedAt: T0 });
    await sweep({ state: "busy", updatedAt: T1 });
    expect(frames()).toEqual([
      expect.objectContaining({
        externalTurn: expect.objectContaining({ state: "busy", updatedAt: T1.toISOString() }),
      }),
    ]);
  });

  it("stays quiet when only the time of reading moved", async () => {
    await sweep({ state: "unknown", updatedAt: T0, observedAt: T0 });
    await sweep({ state: "unknown", updatedAt: T1, observedAt: T1 });
    expect(frames()).toEqual([]);
  });

  it("pushes a state change between two readings dated by the sweep", async () => {
    await sweep({ state: "waiting", updatedAt: T0, observedAt: T0, source: "codex-screen" });
    await sweep({ state: "busy", updatedAt: T1, observedAt: T1, source: "codex-screen" });
    expect(frames()).toEqual([
      expect.objectContaining({ externalTurn: expect.objectContaining({ state: "busy" }) }),
    ]);
  });

  it("pushes a change first seen by the scan terminate and adopt make", async () => {
    await sweep({ state: "busy", updatedAt: T0 });
    vi.mocked(discoverClaudeProcesses).mockResolvedValue([
      { ...proc(CONV), turnState: { state: "idle", updatedAt: T1 } },
    ]);
    await (server as any).sessionHandlers.resolveExternalOwner("some-other-session", "terminate");
    expect(frames()).toEqual([
      expect.objectContaining({ externalTurn: expect.objectContaining({ state: "idle" }) }),
    ]);
  });

  /** Make the next process scan finish only when the returned function is called. */
  const slowScan = (found: DiscoveredProcess[]) => {
    let finish!: () => void;
    vi.mocked(discoverClaudeProcesses).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve(found);
      }),
    );
    return () => finish();
  };
  const slowSweep = (...found: DiscoveredProcess[]) => {
    const finish = slowScan(found);
    (server as any).discoveryCache = null;
    const done = (server as any).sessionHandlers.refreshDiscovery() as Promise<DiscoveredProcess[]>;
    return { finish, done };
  };
  const busy = { ...proc(CONV), turnState: { state: "busy", updatedAt: T0 } as Turn };
  const other = { ...proc("99999999-2222-4333-8444-555555555555"), pid: 5151 };
  const terminate = async (duringKill?: () => void) => {
    const handlers = (server as any).sessionHandlers;
    vi.spyOn(handlers, "terminateExternalOwner").mockImplementation(async () => {
      duringKill?.();
      return true;
    });
    const res = { writeHead: vi.fn(), end: vi.fn(), setHeader: vi.fn() };
    await handlers.handleTerminate(CONV, res);
    expect(res.writeHead.mock.calls[0]?.[0]).toBe(200);
  };
  const liveness = () =>
    broadcast.mock.calls
      .map(([m]) => m as { type: string; processLiveness?: string })
      .filter((m) => m.type === "conversation_updated")
      .map((m) => m.processLiveness);

  it("ignores a sweep that a later-started scan has overtaken", async () => {
    await sweep({ state: "busy", updatedAt: T0 });
    const slow = slowSweep(busy);
    vi.mocked(discoverClaudeProcesses).mockResolvedValue([
      { ...proc(CONV), turnState: { state: "idle", updatedAt: T1 } },
    ]);
    await (server as any).sessionHandlers.resolveExternalOwner("some-other-session", "terminate");
    slow.finish();
    const returned = await slow.done;

    expect(frames()).toEqual([
      expect.objectContaining({ externalTurn: expect.objectContaining({ state: "idle" }) }),
    ]);
    expect((server as any).sessionStore.get(CONV, new Set()).externalTurn.state).toBe("idle");
    expect(returned.map((d) => d.turnState?.state)).toEqual(["idle"]);
    expect((server as any).discoveryCache).toBeNull();
  });

  it("announces a terminated session as gone", async () => {
    await sweep({ state: "busy", updatedAt: T0 });
    await terminate();
    expect(liveness()).toEqual(["gone"]);
  });

  it("does not call a terminated conversation gone while another process runs it", async () => {
    await sweep({ state: "busy", updatedAt: T0 }, { state: "idle", updatedAt: T0 });
    await terminate();
    expect(liveness()).toEqual([]);
    expect(frames()).toEqual([
      expect.objectContaining({ externalTurn: expect.objectContaining({ state: "idle" }) }),
    ]);
  });

  it("does not bring a terminated session back from a sweep that saw it alive", async () => {
    await sweep({ state: "busy", updatedAt: T0 });
    let slow!: ReturnType<typeof slowSweep>;
    await terminate(() => {
      slow = slowSweep(busy);
    });
    slow.finish();
    await slow.done;
    expect(liveness()).toEqual(["gone"]);
    expect((server as any).sessionStore.get(CONV, new Set())).toBeNull();
  });

  it("keeps a process that a sweep found while another session was being terminated", async () => {
    await sweep({ state: "busy", updatedAt: T0 });
    let slow!: ReturnType<typeof slowSweep>;
    await terminate(() => {
      slow = slowSweep(busy, other);
    });
    slow.finish();
    expect((await slow.done).map((d) => d.pid)).toEqual([other.pid]);
    expect((server as any).discoveryCache.entries.map((d: DiscoveredProcess) => d.pid)).toEqual([
      other.pid,
    ]);
    expect(liveness()).toEqual(["gone", "alive"]);
  });

  it("resolves an owner whose scan ran while another session was being terminated", async () => {
    await sweep({ state: "busy", updatedAt: T0 });
    let finish!: () => void;
    let resolved!: Promise<unknown>;
    await terminate(() => {
      finish = slowScan([busy, other]);
      resolved = (server as any).sessionHandlers.resolveExternalOwner(
        other.conversationId,
        "terminate",
      );
    });
    finish();
    expect(await resolved).toMatchObject({ ok: true, owner: { pid: other.pid } });
  });

  it("accepts a new process that reuses a terminated pid", async () => {
    await sweep({ state: "busy", updatedAt: T0 });
    await terminate();
    await sweep({ state: "busy", updatedAt: T1 });
    expect(liveness()).toEqual(["gone", "alive"]);
  });

  it("ignores an owner scan that a later-started sweep has overtaken", async () => {
    await sweep({ state: "busy", updatedAt: T0 });
    const finish = slowScan([busy]);
    const resolved = (server as any).sessionHandlers.resolveExternalOwner(
      "some-other-session",
      "terminate",
    );
    await sweep({ state: "idle", updatedAt: T1 });
    finish();
    await resolved;
    expect(frames()).toHaveLength(1);
    expect((server as any).sessionStore.get(CONV, new Set()).externalTurn.state).toBe("idle");
  });

  it("finishes a terminate when the cache cannot be read", async () => {
    await sweep({ state: "busy", updatedAt: T0 });
    await terminate(() => {
      vi.spyOn((server as any).cache, "getMetaById").mockImplementation(() => {
        throw new Error("disk I/O error");
      });
    });
    expect(liveness()).toEqual(["gone"]);
  });

  it("reads the first process when two run the same conversation, as the list does", async () => {
    const idle: Turn = { state: "idle", updatedAt: T0 };
    await sweep({ state: "busy", updatedAt: T0 }, idle);
    await sweep({ state: "waiting", updatedAt: T1 }, idle);
    expect(frames()).toEqual([
      expect.objectContaining({ externalTurn: expect.objectContaining({ state: "waiting" }) }),
    ]);
  });
});

describe("discovery sweep while clients are connected", () => {
  let server: StreamerServer;

  beforeEach(async () => {
    server = new StreamerServer({ port: 0, apiKey: "tb_test_liveness_timer", localNoAuth: false });
    await server.listen(0, { awaitReady: true });
  });

  afterEach(async () => {
    await server.close();
  });

  it("does not scan when nobody is connected", () => {
    const refresh = vi.spyOn((server as any).sessionHandlers, "refreshDiscovery");
    vi.spyOn((server as any).wsHub, "connectionCount", "get").mockReturnValue(0);
    (server as any).sweepDiscoveryForClients();
    expect(refresh).not.toHaveBeenCalled();
  });

  it("scans when a client is connected", () => {
    const refresh = vi.spyOn((server as any).sessionHandlers, "refreshDiscovery");
    vi.spyOn((server as any).wsHub, "connectionCount", "get").mockReturnValue(1);
    (server as any).sweepDiscoveryForClients();
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
