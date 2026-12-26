import { EventEmitter } from "events";
import { spawn } from "node-pty";
import { GrokBuildPtyRunner } from "../src/grok-build-pty-runner";

vi.mock("node-pty", () => ({
  spawn: vi.fn(() => {
    const events = new EventEmitter();
    return {
      pid: 4242,
      write: vi.fn(),
      kill: vi.fn(),
      resize: vi.fn(),
      onData: (cb: (s: string) => void) => events.on("data", cb),
      onExit: (cb: (s: { exitCode: number }) => void) => events.on("exit", cb),
      emit: events.emit.bind(events),
    };
  }),
}));
vi.mock("../src/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/platform")>()),
  resolveGrokBuildExe: () => "/opt/homebrew/bin/grok",
  clearGrokBuildExeCache: vi.fn(),
}));

describe("Grok Build PTY", () => {
  let runner: GrokBuildPtyRunner;
  beforeEach(() => {
    vi.clearAllMocks();
    runner = new GrokBuildPtyRunner();
  });
  afterEach(() => {
    runner.dispose();
  });
  const proc = () => vi.mocked(spawn).mock.results.at(-1)?.value;

  it("passes an explicit fresh ID, cwd, system prompt and extra dirs without Cursor or Claude flags", async () => {
    const session = await runner.startFresh({
      projectPath: "/tmp/project",
      systemPrompt: "be brief",
      additionalPaths: ["/tmp/other"],
      model: "grok-4",
      effort: "high",
    });
    expect(session.provider).toBe("grok-build");
    expect(spawn).toHaveBeenCalledWith(
      "/opt/homebrew/bin/grok",
      [
        "--cwd",
        "/tmp/project",
        "--session-id",
        session.id,
        "--system-prompt",
        "be brief",
        "--add-dir",
        "/tmp/other",
        "--model",
        "grok-4",
        "--reasoning-effort",
        "high",
      ],
      expect.objectContaining({ cwd: "/tmp/project" }),
    );
    const args = vi.mocked(spawn).mock.calls[0][1] as string[];
    expect(args).not.toContain("--workspace");
    expect(args).not.toContain("--trust");
    expect(args).not.toContain("--always-approve");
    expect(args).not.toContain("--resume");
  });

  it("resumes with --resume and deduplicates concurrent starts", async () => {
    const options = { projectPath: "/tmp/project", resumeId: "native-id" };
    const [a, b] = await Promise.all([
      runner.start("stored-id", options),
      runner.start("stored-id", options),
    ]);
    expect(a.id).toBe(b.id);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(vi.mocked(spawn).mock.calls[0][1]).toEqual([
      "--cwd",
      "/tmp/project",
      "--resume",
      "native-id",
    ]);
  });

  it("forks with --fork and a new session id", async () => {
    const session = await runner.startFork({
      forkFromId: "source-id",
      projectPath: "/tmp/project",
    });
    expect(session.id).not.toBe("source-id");
    expect(vi.mocked(spawn).mock.calls[0][1]).toEqual([
      "--cwd",
      "/tmp/project",
      "--fork",
      "source-id",
      "--session-id",
      session.id,
    ]);
  });

  it("streams raw output and accepts terminal input without scraping gates", async () => {
    const output = vi.fn();
    runner.dispose();
    runner = new GrokBuildPtyRunner({ onOutput: output });
    const s = await runner.startFresh({ projectPath: "/tmp/project" });
    proc().emit("data", "Allow this tool?");
    expect(output).toHaveBeenCalledWith(s.id, "Allow this tool?");
    runner.sendRawKeys(s.id, "\r");
    expect(proc().write).toHaveBeenCalledWith("\r");
    runner.resize(s.id, 90, 30);
    expect(proc().resize).toHaveBeenCalledWith(90, 30);
  });

  it("queues input until the boot fallback, then submits with a separate carriage return", async () => {
    vi.useFakeTimers();
    try {
      const s = await runner.startFresh({ projectPath: "/tmp/project" });
      runner.sendInput(s.id, "hello");
      expect(proc().write).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(8_000);
      expect(proc().write).toHaveBeenCalledWith("hello");
      await vi.advanceTimersByTimeAsync(16);
      expect(proc().write).toHaveBeenCalledWith("\r");
      expect(runner.getInputHistory(s.id)[0].text).toBe("hello");
      await vi.advanceTimersByTimeAsync(2_000);
      expect(runner.getSession(s.id)?.status).toBe("waiting_input");
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels, holds and cleans up the PTY", async () => {
    const s = await runner.startFresh({ projectPath: "/tmp/project" });
    runner.cancel(s.id);
    expect(proc().kill).toHaveBeenCalledWith("SIGINT");
    runner.putOnHold(s.id, "SIGTERM");
    expect(runner.hasSession(s.id)).toBe(false);
  });
});
