import { vi } from "vitest";

vi.mock("child_process", () => ({ execFile: vi.fn() }));
vi.mock("../src/platform", () => ({ locateExecutable: vi.fn() }));
vi.mock("fs", async (orig) => ({ ...(await orig<typeof import("fs")>()), existsSync: vi.fn() }));

import { execFile } from "child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "fs";
import { homedir } from "os";
import { dirname, join } from "path";
import {
  cmdShimUnsafe,
  installedTerminal,
  launchAgentInTerminal,
  launchTerminal,
  macAppPath,
  tmuxHasClient,
} from "../src/handoff/terminal";
import { locateExecutable } from "../src/platform";

const calls: { file: string; args: string[]; opts: { timeout?: number } }[] = [];

function scriptExec(reply: { err?: Error; stdout?: string } = {}) {
  type Cb = (e: Error | null, r: { stdout: string; stderr: string }) => void;
  vi.mocked(execFile).mockImplementation(((
    file: string,
    args: string[],
    optsOrCb: { timeout?: number } | Cb,
    lastCb?: Cb,
  ) => {
    const cb = typeof optsOrCb === "function" ? optsOrCb : (lastCb as Cb);
    const opts = typeof optsOrCb === "function" ? {} : optsOrCb;
    calls.push({ file, args, opts });
    cb(reply.err ?? null, { stdout: reply.stdout ?? "", stderr: "" });
  }) as never);
}

describe("handoff terminal", () => {
  beforeEach(() => {
    calls.length = 0;
  });

  it("opens Ghostty on the threadbase session with argv, not a shell", async () => {
    scriptExec();
    await launchTerminal("ghostty", "/opt/homebrew/bin/tmux");
    expect(calls).toEqual([
      {
        file: "/usr/bin/open",
        args: [
          "-na",
          "Ghostty",
          "--args",
          "-e",
          "/opt/homebrew/bin/tmux",
          "attach",
          "-t",
          "threadbase",
        ],
        opts: { timeout: 3000 },
      },
    ]);
  });

  it.each([
    ["alacritty", "Alacritty", ["-e"]],
    ["rio", "Rio", ["-e"]],
    ["kitty", "kitty", []],
    ["wezterm", "WezTerm", ["start", "--"]],
  ] as const)(
    "opens %s on the threadbase session with its own run-a-command form",
    async (terminal, app, lead) => {
      scriptExec();
      await launchTerminal(terminal, "/opt/homebrew/bin/tmux");
      expect(calls).toEqual([
        {
          file: "/usr/bin/open",
          args: [
            "-na",
            app,
            "--args",
            ...lead,
            "/opt/homebrew/bin/tmux",
            "attach",
            "-t",
            "threadbase",
          ],
          opts: { timeout: 3000 },
        },
      ]);
    },
  );

  it("reports the new terminal apps by their /Applications path", () => {
    vi.mocked(existsSync).mockReturnValue(true);
    expect(installedTerminal("alacritty")?.appPath).toBe("/Applications/Alacritty.app");
    expect(installedTerminal("kitty")?.appPath).toBe("/Applications/kitty.app");
    expect(installedTerminal("wezterm")?.appPath).toBe("/Applications/WezTerm.app");
    expect(installedTerminal("rio")?.appPath).toBe("/Applications/Rio.app");
  });

  it("opens Terminal through osascript, quoting the tmux path for the shell and AppleScript", async () => {
    scriptExec();
    await launchTerminal("terminal", "/opt/homebrew/bin/tmux");
    expect(calls).toEqual([
      {
        file: "/usr/bin/osascript",
        args: [
          "-e",
          'tell application "Terminal"',
          "-e",
          `do script "'/opt/homebrew/bin/tmux' attach -t threadbase"`,
          "-e",
          "activate",
          "-e",
          "end tell",
        ],
        opts: { timeout: 3000 },
      },
    ]);
    calls.length = 0;
    await launchTerminal("terminal", `/my "tools"/it's/tmux`);
    expect(calls[0].args[3]).toBe(
      `do script "'/my \\"tools\\"/it'\\\\''s/tmux' attach -t threadbase"`,
    );
  });

  it("rejects when the launch fails or times out (osascript waiting on the Automation prompt)", async () => {
    scriptExec({
      err: Object.assign(new Error("Command failed"), { killed: true, signal: "SIGTERM" }),
    });
    await expect(launchTerminal("terminal", "/opt/tmux")).rejects.toThrow("Command failed");
  });

  it("asks tmux whether a client is attached to the threadbase session", async () => {
    scriptExec({ stdout: "" });
    await expect(tmuxHasClient("/opt/tmux")).resolves.toBe(false);
    expect(calls[0]).toMatchObject({
      file: "/opt/tmux",
      args: ["list-clients", "-t", "=threadbase"],
    });
    scriptExec({ stdout: "/dev/ttys003: threadbase [120x40 xterm-ghostty] (utf8)\n" });
    await expect(tmuxHasClient("/opt/tmux")).resolves.toBe(true);
  });

  it("reports a configured terminal only while its app is on disk", () => {
    vi.mocked(existsSync).mockReturnValue(true);
    expect(installedTerminal("none")).toBeNull();
    expect(installedTerminal("ghostty")).toEqual({
      name: "Ghostty",
      appPath: "/Applications/Ghostty.app",
    });
    expect(installedTerminal("terminal")).toEqual({
      name: "Terminal",
      appPath: "/System/Applications/Utilities/Terminal.app",
    });
    expect(existsSync).toHaveBeenLastCalledWith("/System/Applications/Utilities/Terminal.app");
    vi.mocked(existsSync).mockReturnValue(false);
    expect(installedTerminal("ghostty")).toBeNull();
  });

  it("runs iTerm2 through osascript, in a login shell", async () => {
    scriptExec();
    await launchTerminal("iterm2", "/opt/homebrew/bin/tmux");
    expect(calls[0].file).toBe("/usr/bin/osascript");
    const cmd = calls[0].args[1].match(/profile command "\/bin\/zsh -l (\S+[\\/]run\.zsh)"$/);
    expect(cmd).not.toBeNull();
    if (cmd === null) throw new Error("expected an iTerm script path");
    // the quoting lives in a script file, which removes its own directory before it runs the line
    const script = readFileSync(cmd[1], "utf8");
    expect(script).toMatch(/^rm -rf '.*tb-handoff-it-.*'\n'\/opt\/homebrew\/bin\/tmux' attach/);
    rmSync(dirname(cmd[1]), { recursive: true, force: true });
  });

  it("finds a macOS terminal app in ~/Applications when /Applications has none", () => {
    const own = join(homedir(), "Applications", "iTerm.app");
    expect(macAppPath("iterm2", (p) => p === own)).toBe(own);
    expect(macAppPath("iterm2", (p) => p === "/Applications/iTerm.app")).toBe(
      "/Applications/iTerm.app",
    );
    expect(macAppPath("iterm2", () => false)).toBeNull();
    vi.mocked(existsSync).mockImplementation((p) => p === own);
    expect(installedTerminal("iterm2")).toEqual({ name: "iTerm2", appPath: own });
  });

  it("flags a .cmd shim with a cmd.exe metacharacter in an argument, and nothing else", () => {
    const shim = "C:\\npm\\claude.cmd";
    expect(cmdShimUnsafe([shim, "--resume", "abc"])).toBe(false);
    for (const bad of ["a&b", "a|b", "100%", 'a"b', "a^b", "a<b", "a>b", "a\nb"]) {
      expect(cmdShimUnsafe([shim, bad])).toBe(true);
    }
    expect(cmdShimUnsafe(["C:\\x\\claude.exe", "a&b"])).toBe(false);
    expect(cmdShimUnsafe(["C:\\x\\run.BAT", "a&b"])).toBe(true);
  });

  describe("launchAgentInTerminal", () => {
    // The wrapper line records its shell's pid first: stand in for the terminal app.
    const withPid = (pid: number | null) => {
      scriptExec();
      const base = vi.mocked(execFile).getMockImplementation() as (...a: unknown[]) => void;
      vi.mocked(execFile).mockImplementation(((
        file: string,
        args: string[],
        ...rest: unknown[]
      ) => {
        // iTerm2 gets the line through a script file named in its command
        const script = args.join(" ").match(/(\S+[\\/]run\.zsh)/)?.[1];
        const line =
          args.find((a) => a.includes("echo $$ > ")) ??
          (script ? readFileSync(script, "utf8") : "");
        // The pid path is the single-quoted token; a Windows temp dir has backslashes and a drive.
        const m = /'([^']*tb-handoff-[^']+[\\/]pid)'/.exec(line);
        if (m && pid !== null) writeFileSync(m[1], `${pid}\n`);
        base(file, args, ...rest);
      }) as never);
    };
    const run = { cwd: "/work/it's", argv: ["/bin/claude", "--resume", "a b"], settleMs: 0 };

    it("runs the agent in Ghostty through a login shell, quoting cwd and argv", async () => {
      withPid(process.pid);
      await launchAgentInTerminal("ghostty", run);
      expect(calls[0].file).toBe("/usr/bin/open");
      expect(calls[0].args.slice(0, 6)).toEqual([
        "-na",
        "Ghostty",
        "--args",
        "-e",
        "/bin/zsh",
        "-lc",
      ]);
      expect(calls[0].args[6]).toMatch(
        /^echo \$\$ > '[^']+'; cd '\/work\/it'\\''s' && exec '\/bin\/claude' '--resume' 'a b'$/,
      );
      expect(calls[0].opts).toEqual({ timeout: 3000 });
    });

    it.each([
      ["alacritty", ["-na", "Alacritty", "--args", "-e"]],
      ["kitty", ["-na", "kitty", "--args"]],
      ["wezterm", ["-na", "WezTerm", "--args", "start", "--"]],
      ["rio", ["-na", "Rio", "--args", "-e"]],
    ] as const)("runs the agent in %s through the same login shell", async (terminal, lead) => {
      withPid(process.pid);
      await launchAgentInTerminal(terminal, run);
      expect(calls[0].file).toBe("/usr/bin/open");
      expect(calls[0].args.slice(0, lead.length)).toEqual(lead);
      expect(calls[0].args.slice(lead.length, lead.length + 2)).toEqual(["/bin/zsh", "-lc"]);
      expect(calls[0].args[lead.length + 2]).toMatch(/exec '\/bin\/claude' '--resume' 'a b'$/);
    });

    it("runs the agent in Terminal through the same login shell", async () => {
      withPid(process.pid);
      await launchAgentInTerminal("terminal", { ...run, cwd: "/work/app" });
      expect(calls[0].file).toBe("/usr/bin/osascript");
      expect(calls[0].args[3]).toMatch(/^do script "exec \/bin\/zsh -lc '.*cd .*\/work\/app.*'"$/);
    });

    it("runs the agent in iTerm2 through a script file, with a command that starts at the login shell", async () => {
      withPid(process.pid);
      await launchAgentInTerminal("iterm2", { ...run, cwd: "/work/app" });
      expect(calls[0].file).toBe("/usr/bin/osascript");
      // iTerm2 refuses a command that does not start with an executable path or has nested quoting
      // (real runs, 2026-12-05), so the command is only `/bin/zsh -l <script>`.
      const cmd = calls[0].args[1].match(
        /^tell application "iTerm" to create window with default profile command "\/bin\/zsh -l (\S+[\\/]run\.zsh)"$/,
      );
      expect(cmd).not.toBeNull();
      if (cmd === null) throw new Error("expected an iTerm script path");
      const script = readFileSync(cmd[1], "utf8");
      expect(script).toMatch(/exec \/bin\/zsh -lc .*\/work\/app.*\/bin\/claude/);
      rmSync(dirname(cmd[1]), { recursive: true, force: true });
    });

    it("rejects when the agent is already gone after settling", async () => {
      withPid(2 ** 22 + 12345);
      await expect(launchAgentInTerminal("ghostty", run)).rejects.toThrow(/exited/);
    });

    it("rejects when the terminal never starts the agent", async () => {
      withPid(null);
      await expect(
        launchAgentInTerminal("ghostty", { ...run, startTimeoutMs: 150 }),
      ).rejects.toThrow(/never started/);
    });

    it("rejects when the launch itself fails", async () => {
      scriptExec({ err: new Error("open failed") });
      await expect(launchAgentInTerminal("ghostty", run)).rejects.toThrow("open failed");
    });
  });

  describe("Windows", () => {
    // The wrapper is base64 UTF-16 on the command line: decode it, and play the terminal
    // by writing the pid file its script names.
    const decode = (args: string[]) =>
      Buffer.from(args[args.indexOf("-EncodedCommand") + 1], "base64").toString("utf16le");
    const withWinPid = (pid: number | null) => {
      scriptExec();
      const base = vi.mocked(execFile).getMockImplementation() as (...a: unknown[]) => void;
      vi.mocked(execFile).mockImplementation(((
        file: string,
        args: string[],
        ...rest: unknown[]
      ) => {
        const m = /Set-Content -Encoding ascii -LiteralPath '([^']+)'/.exec(decode(args));
        if (m && pid !== null) writeFileSync(m[1], `${pid}\n`);
        base(file, args, ...rest);
      }) as never);
    };
    const run = {
      cwd: "C:\\work\\it's",
      argv: ["C:\\bin\\claude.cmd", "--resume", "a b"],
      settleMs: 0,
    };

    it("finds Windows Terminal and the console only on win32, by the exe on PATH", () => {
      vi.mocked(locateExecutable).mockImplementation((e) => (e === "wt.exe" ? "C:\\wt.exe" : null));
      expect(installedTerminal("wt", "win32")).toEqual({
        name: "Windows Terminal",
        appPath: "C:\\wt.exe",
      });
      expect(installedTerminal("console", "win32")).toBeNull();
      expect(installedTerminal("wt", "darwin")).toBeNull();
    });

    it("runs the agent in a new Windows Terminal window through a PowerShell wrapper", async () => {
      withWinPid(process.pid);
      await launchAgentInTerminal("wt", run);
      expect(calls[0].file).toBe("wt.exe");
      expect(calls[0].args.slice(0, 5)).toEqual([
        "-w",
        "new",
        "powershell.exe",
        "-NoProfile",
        "-EncodedCommand",
      ]);
      const script = decode(calls[0].args);
      expect(script).toContain("$PID | Set-Content");
      expect(script).toContain("Set-Location -LiteralPath 'C:\\work\\it''s'");
      expect(script).toMatch(/& 'C:\\bin\\claude\.cmd' '--resume' 'a b'$/);
      expect(calls[0].opts).toEqual({ timeout: 3000 });
    });

    it("runs the agent in a console window through cmd start", async () => {
      withWinPid(process.pid);
      await launchAgentInTerminal("console", run);
      expect(calls[0].file).toBe("cmd.exe");
      expect(calls[0].args.slice(0, 6)).toEqual([
        "/d",
        "/c",
        "start",
        "",
        "powershell.exe",
        "-NoProfile",
      ]);
    });

    it("doubles every PowerShell single-quote variant so a path cannot end its literal", async () => {
      withWinPid(process.pid);
      await launchAgentInTerminal("wt", {
        ...run,
        cwd: "C:\\a\u2018b\u2019c\u201Ad\u201Be'f; calc",
      });
      expect(decode(calls[0].args)).toContain(
        "'C:\\a\u2018\u2018b\u2019\u2019c\u201A\u201Ad\u201B\u201Be''f; calc'",
      );
    });

    it("rejects when the agent is already gone, or never started", async () => {
      withWinPid(2 ** 22 + 12345);
      await expect(launchAgentInTerminal("wt", run)).rejects.toThrow(/exited/);
      withWinPid(null);
      await expect(launchAgentInTerminal("wt", { ...run, startTimeoutMs: 150 })).rejects.toThrow(
        /never started/,
      );
    });
  });
});
