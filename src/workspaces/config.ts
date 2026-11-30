import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { homedir, tmpdir } from "os";
import { dirname, isAbsolute, join } from "path";

/**
 * `~/.threadbase/workspaces.json`, written by `tb-streamer workspaces setup`.
 * The local half of the opt-in; the `tmuxWorkspaces` feature flag must be on
 * too. Separate from external-control.json and handoff.json: provisioning
 * processes on a dedicated server is a different consent from observing a
 * desktop agent or moving a session into the `threadbase` handoff session.
 */
export interface WorkspacesConfig {
  enabled: boolean;
  /** Absolute tmux resolved by setup from the user's shell PATH. */
  tmuxPath: string;
  /** The dedicated server's socket. Defaults to `workspaceSocketPath()`. */
  socketPath: string;
}

export const WORKSPACE_PLATFORMS: readonly NodeJS.Platform[] = ["darwin", "linux"];

/** sun_path is 104 bytes on macOS and 108 on Linux, NUL included. */
export const MAX_SOCKET_PATH_BYTES = 103;

export function workspacesConfigPath(): string {
  const dir = process.env.THREADBASE_CONFIG_DIR ?? join(homedir(), ".threadbase");
  return join(dir, "workspaces.json");
}

/**
 * `$TMUX_TMPDIR` (or the OS temp dir) `/tb-ws-<uid>/s`: next to where tmux
 * keeps its own default socket, short enough for sun_path, and never the
 * user's default server or the `threadbase` handoff session.
 */
export function workspaceSocketPath(
  env: NodeJS.ProcessEnv = process.env,
  uid: number = process.getuid?.() ?? -1,
): string {
  const base = env.TMUX_TMPDIR || (process.platform === "darwin" ? "/tmp" : tmpdir());
  return join(base, `tb-ws-${uid}`, "s");
}

export function validSocketPath(p: string): boolean {
  return isAbsolute(p) && Buffer.byteLength(p, "utf8") <= MAX_SOCKET_PATH_BYTES;
}

/** Read per request, like external-control.json, so re-running setup needs no restart. */
export function readWorkspacesConfig(
  platform: NodeJS.Platform = process.platform,
): WorkspacesConfig | null {
  if (!WORKSPACE_PLATFORMS.includes(platform)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(workspacesConfigPath(), "utf8"));
  } catch {
    return null;
  }
  const c = raw as Partial<WorkspacesConfig> | null;
  if (c?.enabled !== true || typeof c.tmuxPath !== "string" || !isAbsolute(c.tmuxPath)) {
    return null;
  }
  if (!existsSync(c.tmuxPath)) return null;
  const socketPath =
    typeof c.socketPath === "string" && validSocketPath(c.socketPath)
      ? c.socketPath
      : workspaceSocketPath();
  return { enabled: true, tmuxPath: c.tmuxPath, socketPath };
}

export function writeWorkspacesConfig(config: WorkspacesConfig): void {
  const path = workspacesConfigPath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
}
