import { spawn } from "node-pty";
import { PTYManager } from "../src/pty-manager";

vi.mock("node-pty", () => ({
  spawn: vi.fn(() => ({
    pid: 12345,
    onData: vi.fn(),
    onExit: vi.fn(),
    write: vi.fn(),
    kill: vi.fn(),
  })),
}));

// node-pty's Windows kill() throws on any signal, so a hold there must pass none: that call also
// closes the ConPTY host (a conhost.exe leaked per hold otherwise, real Windows run 2026-12-05).
describe("PTYManager.putOnHold kill signal", () => {
  const original = process.platform;
  afterEach(() => Object.defineProperty(process, "platform", { value: original }));

  it.each([
    ["win32", undefined],
    ["darwin", "SIGINT"],
  ])("on %s kills with %s", async (platform, expected) => {
    Object.defineProperty(process, "platform", { value: platform });
    const mgr = new PTYManager({});
    const session = await mgr.startFresh({ projectPath: "/tmp/test", projectName: "test" });
    const proc = vi.mocked(spawn).mock.results.at(-1)?.value;

    mgr.putOnHold(session.id);

    expect(proc.kill).toHaveBeenCalledWith(expected);
  });
});
