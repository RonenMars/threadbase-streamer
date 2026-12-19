import { CodexPtyRunner } from "../src/codex-pty-runner";
import { CopilotPtyRunner } from "../src/copilot-pty-runner";
import { CursorPtyRunner } from "../src/cursor-pty-runner";
import { GrokBuildPtyRunner } from "../src/grok-build-pty-runner";
import { PTYManager } from "../src/pty-manager";

const spawned = vi.hoisted(() => [] as FakeProc[]);

interface FakeProc {
  killed: boolean;
  signal: string | undefined;
  kill: (signal?: string) => void;
  exit: (exitCode: number) => void;
  data: (chunk: string) => void;
}

// Mirrors node-pty's WindowsTerminal.kill, which refuses any signal.
vi.mock("node-pty", () => ({
  spawn: vi.fn(() => {
    let onExit: (e: { exitCode: number }) => void = () => {};
    let onData: (d: string) => void = () => {};
    const proc = {
      pid: 12345,
      killed: false,
      signal: undefined as string | undefined,
      onData: (cb: typeof onData) => {
        onData = cb;
      },
      onExit: (cb: typeof onExit) => {
        onExit = cb;
      },
      write: vi.fn(),
      resize: vi.fn(),
      kill(signal?: string) {
        if (signal && process.platform === "win32") {
          throw new Error("Signals not supported on windows.");
        }
        proc.killed = true;
        proc.signal = signal;
      },
      exit: (exitCode: number) => onExit({ exitCode }),
      data: (chunk: string) => onData(chunk),
    };
    spawned.push(proc);
    return proc;
  }),
}));

const realPlatform = process.platform;
const setPlatform = (value: NodeJS.Platform) =>
  Object.defineProperty(process, "platform", { value, configurable: true });

const runners = [
  ["claude", () => new PTYManager({})],
  ["codex", () => new CodexPtyRunner({})],
  ["cursor", () => new CursorPtyRunner({})],
  ["copilot", () => new CopilotPtyRunner({})],
  ["grok-build", () => new GrokBuildPtyRunner({})],
] as const;

describe.each(runners)("%s runner — ending a PTY", (_name, make) => {
  const options = { projectPath: "/tmp/test", projectName: "test" };

  beforeEach(() => {
    spawned.length = 0;
  });
  afterEach(() => setPlatform(realPlatform));

  it.each(["SIGINT", "SIGKILL"] as const)("kills the process on Windows (%s hold)", async (sig) => {
    setPlatform("win32");
    const mgr = make();
    const session = await mgr.startFresh(options);

    mgr.putOnHold(session.id, sig);

    expect(spawned[0].killed).toBe(true);
    expect(spawned[0].signal).toBeUndefined();
    mgr.dispose();
  });

  it("kills the process on Windows at dispose", async () => {
    setPlatform("win32");
    const mgr = make();
    await mgr.startFresh(options);

    mgr.dispose();

    expect(spawned[0].killed).toBe(true);
  });

  it("keeps sending the signal elsewhere", async () => {
    setPlatform("linux");
    const mgr = make();
    const session = await mgr.startFresh(options);

    mgr.putOnHold(session.id);

    expect(spawned[0].signal).toBe("SIGINT");
    mgr.dispose();
  });

  it.each(["start", "startFresh"] as const)(
    "ignores a replaced process (first from %s)",
    async (first) => {
      const mgr = make();
      let id = "11111111-1111-4111-8111-111111111111";
      if (first === "start") await mgr.start(id, options);
      else id = (await mgr.startFresh(options)).id;
      mgr.putOnHold(id);
      await mgr.start(id, options);

      spawned[0].data("stale output");
      spawned[0].exit(1);

      expect(mgr.hasSession(id)).toBe(true);
      expect(mgr.getSession(id)?.status).toBe("running");
      expect(mgr.getOutput(id)).not.toContain("stale output");

      spawned[1].exit(0);
      expect(mgr.getSession(id)?.status ?? "idle").toBe("idle");
      mgr.dispose();
    },
  );
});

describe("codex runner — startup failure", () => {
  afterEach(() => setPlatform(realPlatform));

  it("kills the process on Windows", async () => {
    spawned.length = 0;
    setPlatform("win32");
    const mgr = new CodexPtyRunner({});
    const session = await mgr.startFresh({ projectPath: "/tmp/test", projectName: "test" });
    const internals = mgr as unknown as {
      sessions: Map<string, unknown>;
      failStartup: (id: string, s: unknown, code: string, message: string) => void;
    };

    internals.failStartup(session.id, internals.sessions.get(session.id), "test", "test");

    expect(spawned[0].killed).toBe(true);
    mgr.dispose();
  });
});
