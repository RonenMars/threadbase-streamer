import { execFile } from "child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { homedir, tmpdir } from "os";
import { basename, join } from "path";
import { promisify } from "util";
import { locateExecutable } from "../platform";
import type { HandoffTerminal } from "./config";
import { HANDOFF_TMUX_SESSION } from "./tmux";

/** Terminal apps setup offers and a handoff opens, keyed by the config value. */
export const TERMINAL_APPS = {
  ghostty: { name: "Ghostty", appPath: "/Applications/Ghostty.app" },
  terminal: { name: "Terminal", appPath: "/System/Applications/Utilities/Terminal.app" },
  alacritty: { name: "Alacritty", appPath: "/Applications/Alacritty.app" },
  kitty: { name: "kitty", appPath: "/Applications/kitty.app" },
  wezterm: { name: "WezTerm", appPath: "/Applications/WezTerm.app" },
  rio: { name: "Rio", appPath: "/Applications/Rio.app" },
  iterm2: { name: "iTerm2", appPath: "/Applications/iTerm.app" },
} as const;

/** Windows terminals, keyed by the config value; `exe` is looked up on PATH. */
export const WINDOWS_TERMINALS = {
  wt: { name: "Windows Terminal", exe: "wt.exe" },
  console: { name: "Console window", exe: "cmd.exe" },
} as const;

/**
 * What each app takes before the command to run, after `open -na <app> --args`.
 * From each app's CLI docs; Terminal is not here, it goes through AppleScript.
 */
const RUN_PREFIX = {
  ghostty: ["-e"],
  alacritty: ["-e"],
  rio: ["-e"],
  kitty: [],
  wezterm: ["start", "--"],
} as const;

/**
 * True when a Windows agent is a `.cmd`/`.bat` shim and an argument holds a
 * character cmd.exe would act on: PowerShell hands a shim to cmd.exe, which
 * reads `&`, `|`, `%` and the rest as syntax whatever the quoting. Checked
 * before the agent is stopped, so the session is left running.
 */
export function cmdShimUnsafe(argv: string[]): boolean {
  return /\.(cmd|bat)$/i.test(argv[0] ?? "") && argv.slice(1).some((a) => /[&|<>^%"\r\n]/.test(a));
}

/** osascript can block on the macOS Automation permission prompt. */
export const TERMINAL_LAUNCH_TIMEOUT_MS = 3_000;

/** The configured terminal app, or null for "none" or an app no longer on disk. */
export function installedTerminal(
  terminal: HandoffTerminal,
  platform: NodeJS.Platform = process.platform,
): { name: string; appPath: string } | null {
  if (terminal === "none") return null;
  if (terminal === "wt" || terminal === "console") {
    if (platform !== "win32") return null;
    const { name, exe } = WINDOWS_TERMINALS[terminal];
    const appPath = locateExecutable(exe);
    return appPath ? { name, appPath } : null;
  }
  const appPath = macAppPath(terminal);
  return appPath ? { name: TERMINAL_APPS[terminal].name, appPath } : null;
}

/** Where a macOS terminal app is installed: /Applications, or a per-user ~/Applications. */
export function macAppPath(
  terminal: keyof typeof TERMINAL_APPS,
  exists: (path: string) => boolean = existsSync,
): string | null {
  const { appPath } = TERMINAL_APPS[terminal];
  if (exists(appPath)) return appPath;
  // `open -na <name>` finds the app wherever it is, so the per-user copy launches too.
  const own = join(homedir(), "Applications", basename(appPath));
  return exists(own) ? own : null;
}

/** True when a terminal is already attached to the `threadbase` session. */
export async function tmuxHasClient(tmuxPath: string): Promise<boolean> {
  const { stdout } = await promisify(execFile)(tmuxPath, [
    "list-clients",
    "-t",
    `=${HANDOFF_TMUX_SESSION}`,
  ]);
  return stdout.trim() !== "";
}

const shq = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
// PowerShell also reads the curly single quotes as quote characters, so each one doubles too.
const psq = (s: string) => `'${s.replace(/['\u2018\u2019\u201A\u201B]/g, (q) => q + q)}'`;

/**
 * Windows has no `exec`, so a PowerShell wrapper records its own pid and runs the
 * agent as its child: the pid lives as long as the agent does. The script goes in
 * as base64 UTF-16, which needs no quoting for cmd.exe, wt or PowerShell.
 */
function windowsWrapper(pidFile: string, cwd: string, argv: string[]): string[] {
  const script = `$PID | Set-Content -Encoding ascii -LiteralPath ${psq(pidFile)}; Set-Location -LiteralPath ${psq(cwd)}; & ${argv.map(psq).join(" ")}`;
  return [
    "powershell.exe",
    "-NoProfile",
    "-EncodedCommand",
    Buffer.from(script, "utf16le").toString("base64"),
  ];
}

/**
 * Run `argv` in `cwd` in a new window of `terminal`, with no tmux. A login
 * shell supplies the user's PATH, which `open` and launchd lack and the
 * agent's own CLI needs; `exec` leaves the agent as the window's process.
 * The shell first records its pid, which `exec` keeps, so the launch can
 * tell an agent that started from one that never did or died at once:
 * rejects when no pid appears within `startTimeoutMs` or it is gone after
 * `settleMs`, as tmux mode does for its pane.
 */
export async function launchAgentInTerminal(
  terminal: Exclude<HandoffTerminal, "none">,
  run: { cwd: string; argv: string[]; settleMs: number; startTimeoutMs?: number },
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "tb-handoff-"));
  try {
    const pidFile = join(dir, "pid");
    const line = `echo $$ > ${shq(pidFile)}; cd ${shq(run.cwd)} && exec ${run.argv.map(shq).join(" ")}`;
    const windows = terminal === "wt" || terminal === "console";
    await runTerminal(
      terminal,
      windows ? windowsWrapper(pidFile, run.cwd, run.argv) : ["/bin/zsh", "-lc", line],
      `exec /bin/zsh -lc ${shq(line)}`,
    );
    const deadline = Date.now() + (run.startTimeoutMs ?? 10_000);
    let pid = 0;
    while (!pid) {
      try {
        pid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10) || 0;
      } catch {
        // not written yet
      }
      if (pid) break;
      if (Date.now() > deadline) throw new Error("terminal never started the agent");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await new Promise((resolve) => setTimeout(resolve, run.settleMs));
    try {
      process.kill(pid, 0);
    } catch {
      throw new Error(`agent process ${pid} exited`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Open `terminal` attached to the `threadbase` session; rejects on failure or timeout. */
export async function launchTerminal(
  terminal: Exclude<HandoffTerminal, "none">,
  tmuxPath: string,
): Promise<void> {
  const attach = ["attach", "-t", HANDOFF_TMUX_SESSION];
  await runTerminal(terminal, [tmuxPath, ...attach], `${shq(tmuxPath)} ${attach.join(" ")}`);
}

/** A one-shot script that deletes its own directory, then runs `line`; returns its path. */
function iterm2Script(line: string): string {
  const dir = mkdtempSync(join(tmpdir(), "tb-handoff-it-"));
  const path = join(dir, "run.zsh");
  writeFileSync(path, `rm -rf ${shq(dir)}\n${line}\n`, { mode: 0o600 });
  return path;
}

/** `argv` goes to the app as its run-a-command arguments; shellLine goes to Terminal's `do script`. */
async function runTerminal(
  terminal: Exclude<HandoffTerminal, "none">,
  argv: string[],
  shellLine: string,
): Promise<void> {
  const [file, args] =
    terminal === "wt"
      ? ["wt.exe", ["-w", "new", ...argv]]
      : terminal === "console"
        ? ["cmd.exe", ["/d", "/c", "start", "", ...argv]]
        : terminal === "iterm2"
          ? [
              "/usr/bin/osascript",
              [
                "-e",
                // iTerm2 parses `command` with its own rules, which choke on nested shell quoting
                // (real run, 2026-12-05), so it runs a script file and the quoting stays in the file.
                `tell application "iTerm" to create window with default profile command ${JSON.stringify(`/bin/zsh -l ${iterm2Script(shellLine)}`)}`,
              ],
            ]
          : terminal !== "terminal"
            ? [
                "/usr/bin/open",
                ["-na", TERMINAL_APPS[terminal].name, "--args", ...RUN_PREFIX[terminal], ...argv],
              ]
            : [
                "/usr/bin/osascript",
                [
                  "-e",
                  'tell application "Terminal"',
                  // do script runs a shell line: the line is quoted for the shell by the
                  // caller, then for AppleScript, whose string escapes match JSON's for paths.
                  "-e",
                  `do script ${JSON.stringify(shellLine)}`,
                  "-e",
                  "activate",
                  "-e",
                  "end tell",
                ],
              ];
  await promisify(execFile)(file, args, { timeout: TERMINAL_LAUNCH_TIMEOUT_MS });
}
