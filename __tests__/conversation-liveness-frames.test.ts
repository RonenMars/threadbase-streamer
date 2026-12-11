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
