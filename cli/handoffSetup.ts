import { existsSync } from "node:fs";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import {
  type HandoffTerminal,
  handoffConfigPath,
  readHandoffConfig,
  writeHandoffConfig,
} from "../src/handoff/config";
import { TERMINAL_APPS, WINDOWS_TERMINALS } from "../src/handoff/terminal";
import { HANDOFF_ATTACH_COMMAND } from "../src/handoff/tmux";
import { locateExecutable } from "../src/platform";

export interface HandoffSetupDeps {
  log: { info: (msg: string) => void; error: (msg: string) => void };
  ask?: (question: string) => Promise<string>;
  platform?: NodeJS.Platform;
  locate?: (exe: string) => string | null;
  appExists?: (appPath: string) => boolean;
}

/** Shown by the picker's last entry: what a handoff needs, and who does not offer it. */
function unsupportedTerminalsNote(hasTmux: boolean, windows: boolean): string {
  if (windows) {
    return [
      "Why isn't my terminal listed?",
      "A handoff opens a new window that runs one command, with nothing typed.",
      `Supported: ${Object.values(WINDOWS_TERMINALS)
        .map((a) => a.name)
        .join(", ")}.`,
      "Not supported, as far as we know:",
      "  - Git Bash (mintty), ConEmu, Cmder, Tabby, Hyper, Alacritty, WezTerm, kitty: not wired in on Windows yet.",
      "  - Terminals inside VS Code or JetBrains: not standalone apps.",
      "  - tmux: Windows has no native tmux, so a handoff always runs the agent in the window itself.",
    ].join("\n");
  }
  const supported = Object.values(TERMINAL_APPS)
    .map((a) => a.name)
    .join(", ");
  return [
    "Why isn't my terminal listed?",
    "A handoff opens a new window that runs one command, with nothing typed. That needs an app that takes the command on its command line, or through AppleScript, and that is installed in /Applications.",
    `Supported: ${supported}.`,
    "Not supported, as far as we know:",
    "  - iTerm2: runs a command only through AppleScript, which is not wired in yet.",
    "  - Warp: has no documented way to open a window running a given command.",
    "  - Hyper, Tabby: Electron apps with no command-line way to run a command in a new window.",
    "  - Terminals inside VS Code, Zed or JetBrains: not standalone apps.",
    "  - A supported app installed elsewhere, such as ~/Applications, is not found.",
    hasTmux
      ? "You can still pick the tmux-only option and attach from any terminal: tmux attach -t threadbase"
      : "Installing tmux (brew install tmux) lets you attach from any terminal: tmux attach -t threadbase",
  ].join("\n");
}

async function defaultAsk(question: string): Promise<string> {
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

/**
 * `tb-streamer handoff setup`: turn "Hand off to Terminal" on or off, and
 * pick the terminal app a handoff may open.
 * Re-runnable; the streamer reads the result per request, so no restart.
 */
export async function runHandoffSetup(deps: HandoffSetupDeps): Promise<number> {
  const platform = deps.platform ?? process.platform;
  if (platform !== "darwin" && platform !== "win32") {
    deps.log.error("Hand off to Terminal is macOS and Windows only for now.");
    return 1;
  }
  const windows = platform === "win32";
  const locate = deps.locate ?? locateExecutable;
  // Resolved from this shell's PATH: the launchd streamer's PATH lacks Homebrew.
  // Windows has no tmux.
  const tmuxPath = windows ? null : locate("tmux");

  const current = readHandoffConfig(platform);
  const appExists = deps.appExists ?? existsSync;
  const terminals: { label: string; enabled: boolean; terminal: HandoffTerminal }[] = windows
    ? (Object.keys(WINDOWS_TERMINALS) as (keyof typeof WINDOWS_TERMINALS)[])
        .filter((t) => locate(WINDOWS_TERMINALS[t].exe))
        .map((t) => ({ label: WINDOWS_TERMINALS[t].name, enabled: true, terminal: t }))
    : (Object.keys(TERMINAL_APPS) as (keyof typeof TERMINAL_APPS)[])
        .filter((t) => appExists(TERMINAL_APPS[t].appPath))
        .map((t) => ({ label: TERMINAL_APPS[t].name, enabled: true, terminal: t }));
  // Without tmux the terminal app is the only place a handoff can run the agent.
  if (!tmuxPath && terminals.length === 0) {
    deps.log.error(
      windows
        ? "No terminal found: neither Windows Terminal (wt.exe) nor cmd.exe is on PATH."
        : `tmux not found on PATH and no terminal app (${Object.values(TERMINAL_APPS)
            .map((a) => a.name)
            .join(", ")}) found. Install tmux with: brew install tmux`,
    );
    return 1;
  }
  const options: { label: string; enabled: boolean; terminal: HandoffTerminal }[] = [
    ...terminals,
    ...(tmuxPath
      ? [{ label: "Don't open a terminal (tmux only)", enabled: true, terminal: "none" as const }]
      : []),
    { label: "Disable handoff", enabled: false, terminal: "none" },
  ];
  const found = options.findIndex((o) => o.enabled && o.terminal === current?.terminal);
  // A configured app that is no longer on disk falls back to tmux only.
  const defaultIndex = !current ? options.length - 1 : found === -1 ? options.length - 2 : found;
  const ask = deps.ask ?? defaultAsk;
  deps.log.info(
    (tmuxPath
      ? `Hand off to Terminal moves a session from the app into tmux on this Mac.\n`
      : windows
        ? `Hand off to Terminal runs the session straight in a terminal window on this PC (Windows has no tmux).\n`
        : `tmux is not installed, so Hand off to Terminal will run the session straight in a terminal app (no tmux; brew install tmux adds it).\n`) +
      `Which terminal app should a handoff open, when you ask it to from the app?\n` +
      [...options.map((o) => o.label), "Why isn't my terminal listed?"]
        .map((label, i) => `  ${i + 1}) ${label}`)
        .join("\n"),
  );
  // The entry after the options only explains, then asks again.
  let answer = (await ask(`Choice [${defaultIndex + 1}]: `)).trim();
  while (answer === String(options.length + 1)) {
    deps.log.info(unsupportedTerminalsNote(!!tmuxPath, windows));
    answer = (await ask(`Choice [${defaultIndex + 1}]: `)).trim();
  }
  const chosen = answer === "" ? options[defaultIndex] : options[Number(answer) - 1];
  if (!chosen || (answer !== "" && !/^\d+$/.test(answer))) {
    deps.log.error(`Unknown choice "${answer}"; nothing changed.`);
    return 1;
  }
  const { enabled, terminal } = chosen;

  writeHandoffConfig({ enabled, tmuxPath: tmuxPath ?? null, terminal });
  deps.log.info(
    enabled
      ? `Enabled (tmux: ${tmuxPath ?? "none"}, terminal: ${terminal}). Wrote ${handoffConfigPath()}.` +
          (tmuxPath ? `\nAttach to handed-off sessions with: ${HANDOFF_ATTACH_COMMAND}` : "")
      : `Disabled. Wrote ${handoffConfigPath()}.`,
  );
  return 0;
}
