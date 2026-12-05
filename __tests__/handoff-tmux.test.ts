import { vi } from "vitest";

vi.mock("child_process", () => ({ execFile: vi.fn() }));

import { execFile } from "child_process";
import { openTmuxWindow } from "../src/handoff/tmux";

type Reply = { err?: Error; stdout?: string };
const calls: string[][] = [];
const envs: unknown[] = [];

function scriptTmux(replies: Record<string, Reply>) {
  vi.mocked(execFile).mockImplementation(((
    _file: string,
    args: string[],
    opts: { env: unknown },
    cb: (e: Error | null, r: { stdout: string; stderr: string }) => void,
  ) => {
    calls.push(args);
    envs.push(opts.env);
    const r = replies[args[0]] ?? {};
    cb(r.err ?? null, { stdout: r.stdout ?? "", stderr: "" });
  }) as never);
}

const opts = {
  name: "app-abc123",
  cwd: "/work/app",
  argv: ["/bin/claude", "--resume", "x"],
  env: { PATH: "/bin" },
  settleMs: 0,
};

describe("openTmuxWindow", () => {
  beforeEach(() => {
    calls.length = 0;
    envs.length = 0;
  });

  it("creates the session detached when it is missing", async () => {
    scriptTmux({
      "has-session": { err: new Error("no session") },
      "new-session": { stdout: "%7\n" },
      "display-message": { stdout: "0\n" },
    });
    await expect(openTmuxWindow("/opt/tmux", opts)).resolves.toBe("%7");
    expect(calls[1]).toEqual([
      "new-session",
      "-d",
      "-P",
      "-F",
      "#{pane_id}",
      "-s",
      "threadbase",
      "-n",
      "app-abc123",
      "-c",
      "/work/app",
      "--",
      "/bin/claude",
      "--resume",
      "x",
    ]);
    expect(calls[2]).toEqual(["display-message", "-p", "-t", "%7", "#{pane_dead}"]);
    expect(envs.every((e) => e === opts.env)).toBe(true);
  });

  it("escapes a project path and window name so tmux formats cannot run a command", async () => {
    scriptTmux({ "new-window": { stdout: "%9\n" }, "display-message": { stdout: "0\n" } });
    await openTmuxWindow("/opt/tmux", {
      ...opts,
      name: "x#(id)-abc",
      cwd: "/work/x#(touch y)#{pane_id}",
    });
    const args = calls[1];
    expect(args[args.indexOf("-n") + 1]).toBe("x##(id)-abc");
    expect(args[args.indexOf("-c") + 1]).toBe("/work/x##(touch y)##{pane_id}");
  });

  it("adds a window to an existing session", async () => {
    scriptTmux({ "new-window": { stdout: "%8\n" }, "display-message": { stdout: "0\n" } });
    await openTmuxWindow("/opt/tmux", opts);
    expect(calls[1].slice(0, 6)).toEqual([
      "new-window",
      "-P",
      "-F",
      "#{pane_id}",
      "-t",
      "=threadbase:",
    ]);
  });

  it("rejects when the pane is gone, dead, or the server died after settling", async () => {
    // Real tmux: a gone pane prints nothing and exits 0 while the server lives.
    scriptTmux({ "new-window": { stdout: "%9\n" }, "display-message": { stdout: "" } });
    await expect(openTmuxWindow("/opt/tmux", opts)).rejects.toThrow(/exited/);
    // remain-on-exit keeps the pane and reports it dead.
    scriptTmux({ "new-window": { stdout: "%9\n" }, "display-message": { stdout: "1\n" } });
    await expect(openTmuxWindow("/opt/tmux", opts)).rejects.toThrow(/exited/);
    // The last window closing takes a fresh server with it.
    scriptTmux({
      "has-session": { err: new Error("no session") },
      "new-session": { stdout: "%9\n" },
      "display-message": { err: new Error("no server running") },
    });
    await expect(openTmuxWindow("/opt/tmux", opts)).rejects.toThrow(/no server/);
  });

  it("checks the pane only after settleMs", async () => {
    vi.useFakeTimers();
    try {
      scriptTmux({ "new-window": { stdout: "%5\n" }, "display-message": { stdout: "0\n" } });
      const done = openTmuxWindow("/opt/tmux", { ...opts, settleMs: 1000 });
      await vi.advanceTimersByTimeAsync(999);
      expect(calls.map((c) => c[0])).not.toContain("display-message");
      await vi.advanceTimersByTimeAsync(1);
      await expect(done).resolves.toBe("%5");
      expect(calls.at(-1)?.[0]).toBe("display-message");
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects when tmux itself fails", async () => {
    scriptTmux({ "new-window": { err: new Error("boom") } });
    await expect(openTmuxWindow("/opt/tmux", opts)).rejects.toThrow("boom");
  });
});
