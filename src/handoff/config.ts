import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { homedir } from "os";
import { dirname, join } from "path";

export const HANDOFF_TERMINALS = [
  "none",
  "ghostty",
  "terminal",
  "alacritty",
  "kitty",
  "wezterm",
  "rio",
  "iterm2",
  "wt",
  "console",
] as const;
export type HandoffTerminal = (typeof HANDOFF_TERMINALS)[number];
/** The terminals a Windows handoff can open: Windows Terminal, or a plain console window. */
export const WINDOWS_HANDOFF_TERMINALS: readonly HandoffTerminal[] = ["wt", "console"];

/** `~/.threadbase/handoff.json`, written by `tb-streamer handoff setup`. */
export interface HandoffConfig {
  enabled: boolean;
  /**
   * Absolute path resolved by setup from the user's shell PATH; launchd's PATH differs.
   * null: no tmux on this Mac, so a handoff runs the agent straight in `terminal`.
   */
  tmuxPath: string | null;
  /** App a handoff may open on the tmux session. Missing or unknown reads as "none". */
  terminal: HandoffTerminal;
}

// Resolved per call like server-identity.ts, so tests redirect it with THREADBASE_CONFIG_DIR.
export function handoffConfigPath(): string {
  const dir = process.env.THREADBASE_CONFIG_DIR ?? join(homedir(), ".threadbase");
  return join(dir, "handoff.json");
}

/**
 * The usable handoff config, or null when handoff is off. Read per request so
 * re-running setup applies without a restart. /api/info, setup and the
 * endpoint all ask this one function, so they cannot disagree.
 *
 * macOS and Windows; Windows has no tmux, so it always runs the agent straight in
 * a terminal window. Linux is not supported: under systemd a tmux server the streamer starts lives in
 * the service's cgroup and dies with the next service restart.
 */
export function readHandoffConfig(
  platform: NodeJS.Platform = process.platform,
): HandoffConfig | null {
  if (platform !== "darwin" && platform !== "win32") return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(handoffConfigPath(), "utf8"));
  } catch {
    return null;
  }
  const c = raw as Partial<HandoffConfig> | null;
  if (c?.enabled !== true) return null;
  const tmuxPath = c.tmuxPath;
  if (tmuxPath !== null && (typeof tmuxPath !== "string" || !existsSync(tmuxPath))) return null;
  const terminal = HANDOFF_TERMINALS.find((t) => t === c.terminal) ?? "none";
  if (
    platform === "win32" &&
    (tmuxPath !== null || !WINDOWS_HANDOFF_TERMINALS.includes(terminal))
  ) {
    return null;
  }
  // Without tmux the terminal app is the only place the agent can run.
  if (tmuxPath === null && terminal === "none") return null;
  return { enabled: true, tmuxPath, terminal };
}

export function writeHandoffConfig(config: HandoffConfig): void {
  const path = handoffConfigPath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
}
