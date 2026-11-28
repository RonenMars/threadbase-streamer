import { EventEmitter } from "events";
import { spawn as mockSpawn } from "node-pty";
import type { PermissionMode } from "../src/claude-flags";
import { DEFAULT_PERMISSION_MODE } from "../src/claude-flags";
import { CodexPtyRunner } from "../src/codex-pty-runner";
import { CopilotPtyRunner } from "../src/copilot-pty-runner";
import { CursorPtyRunner } from "../src/cursor-pty-runner";
import { PTYManager } from "../src/pty-manager";

vi.mock("node-pty", () => ({
  spawn: vi.fn(() => {
    const ee = new EventEmitter();
    return {
      pid: 12345,
      onData: (cb: (data: string) => void) => ee.on("data", cb),
      onExit: (cb: (e: { exitCode: number }) => void) => ee.on("exit", cb),
      write: vi.fn(),
      kill: vi.fn(),
      resize: vi.fn(),
    };
  }),
}));

const BYPASS = [
  {
    name: "codex",
    make: () => new CodexPtyRunner(),
    flag: "--dangerously-bypass-approvals-and-sandbox",
  },
  { name: "cursor", make: () => new CursorPtyRunner(), flag: "--force" },
  { name: "copilot", make: () => new CopilotPtyRunner(), flag: "--allow-all" },
];

function lastArgs(): string[] {
  const calls = vi.mocked(mockSpawn).mock.calls;
  return calls[calls.length - 1][1] as string[];
}

const base = { projectPath: "/tmp/test", projectName: "test" };

describe("default permission mode", () => {
  it("is bypassPermissions", () => {
    expect(DEFAULT_PERMISSION_MODE).toBe("bypassPermissions");
  });

  it("applies to Claude when no mode is given", async () => {
    const mgr = new PTYManager();
    await mgr.startFresh(base);
    const args = lastArgs();
    expect(args[args.indexOf("--permission-mode") + 1]).toBe("bypassPermissions");
    expect(args[args.indexOf("--settings") + 1]).toContain("skipDangerousModePermissionPrompt");
    mgr.dispose();
  });

  for (const { name, make, flag } of BYPASS) {
    for (const path of ["startFresh", "start"] as const) {
      const run = async (permissionMode?: PermissionMode) => {
        const runner = make();
        const options = { ...base, ...(permissionMode && { permissionMode }) };
        if (path === "start") await runner.start("uuid-resume", options);
        else await runner.startFresh(options);
        const args = lastArgs();
        runner.dispose();
        return args;
      };

      it(`${name} ${path} bypasses by default`, async () => {
        expect(await run()).toContain(flag);
      });

      it(`${name} ${path} keeps prompts in any other mode`, async () => {
        expect(await run("acceptEdits")).not.toContain(flag);
      });
    }
  }

  it("codex fork follows the mode", async () => {
    const runner = new CodexPtyRunner();
    await runner.startFork({ ...base, forkFromId: "abc" });
    expect(lastArgs()).toContain("--dangerously-bypass-approvals-and-sandbox");
    await runner.startFork({ ...base, forkFromId: "abc", permissionMode: "manual" });
    expect(lastArgs()).not.toContain("--dangerously-bypass-approvals-and-sandbox");
    runner.dispose();
  });
});
