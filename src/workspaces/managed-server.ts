import { randomUUID } from "crypto";
import { chmodSync, lstatSync, mkdirSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import {
  createTmuxExec,
  directArgv,
  escapeFormat,
  isManagedSessionName,
  isPaneId,
  isSessionId,
  isWindowId,
  TmuxError,
  type TmuxExec,
} from "../tmux/client";
import {
  bootIdentity,
  checkSocket,
  identifyServer,
  type TmuxServer,
} from "../tmux/server-registry";

/**
 * The dedicated tmux server workspaces live on. Isolates topology from the
 * user's default server and the `threadbase` handoff session; it is not an OS
 * sandbox (spec §6.1): panes run as this user with this user's access.
 */

/**
 * Fixed, written by us, read once when the server starts. Only the dedicated
 * server gets it; the user's own tmux options are never touched. No
 * `source-file`, so nothing from a project or `~/.tmux.conf` is ever read.
 */
export const MANAGED_TMUX_CONF = [
  "# Written by threadbase-streamer for the managed workspace server. Do not edit.",
  "set -g remain-on-exit on",
  "set -g history-limit 5000",
  "set -s set-clipboard off",
  "",
].join("\n");

/** The inert process a workspace is created with. Not a shell. */
export const PLACEHOLDER_ARGV = ["/usr/bin/tail", "-f", "/dev/null"] as const;

export const SERVER_INSTANCE_OPTION = "@threadbase_server_instance";
export const WORKSPACE_MARKER_OPTION = "@threadbase_workspace_id";
export const PANE_MARKER_OPTION = "@threadbase_pane_id";

export type SocketDirProblem = "not_dir" | "symlink" | "foreign_owner" | "unsafe_mode";

/**
 * Create the socket's directory 0700 if missing, then check it the way tmux
 * checks its own: a real directory, owned by us, reachable by nobody else.
 * Never chmods an existing directory into shape: one that is wrong was not
 * made by us.
 */
export function ensureSocketDir(
  socketPath: string,
  uid: number = process.getuid?.() ?? -1,
): SocketDirProblem | null {
  const dir = dirname(socketPath);
  let created = false;
  try {
    mkdirSync(dir, { mode: 0o700 });
    created = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
  // mkdir's mode is masked by the umask; make sure of the one we just made.
  if (created) chmodSync(dir, 0o700);
  const st = lstatSync(dir);
  if (st.isSymbolicLink()) return "symlink";
  if (!st.isDirectory()) return "not_dir";
  if (st.uid !== uid) return "foreign_owner";
  if ((st.mode & 0o077) !== 0) return "unsafe_mode";
  return null;
}

export function managedConfPath(socketPath: string): string {
  return join(dirname(socketPath), "tmux.conf");
}

export interface ManagedServerDeps {
  tmuxPath: string;
  socketPath: string;
  /** Injectable for tests. */
  exec?: TmuxExec;
  startExec?: TmuxExec;
}

export interface LiveServer extends TmuxServer {
  instance: string | null;
}

export interface ProvisionedSession {
  server: LiveServer;
  sessionId: `$${number}`;
  windowId: `@${number}`;
  paneId: `%${number}`;
  panePid: number;
}

export class ManagedServer {
  readonly socketPath: string;
  readonly exec: TmuxExec;
  private readonly startExec: TmuxExec;
  /** One provisioning at a time, so two creates cannot both start a server. */
  private provisionChain: Promise<unknown> = Promise.resolve();

  constructor(deps: ManagedServerDeps) {
    this.socketPath = deps.socketPath;
    this.exec = deps.exec ?? createTmuxExec(deps.tmuxPath);
    this.startExec =
      deps.startExec ??
      createTmuxExec(deps.tmuxPath, {
        startServer: { configPath: managedConfPath(deps.socketPath) },
      });
  }

  /**
   * The live server, or null when there provably is none (no socket, or a
   * socket with no server behind it). Throws TmuxError for anything that is
   * not proof of absence (a timeout, an untrusted socket), so a caller can
   * tell "gone" from "can't tell". Never starts a server: `-N`.
   */
  async identify(): Promise<LiveServer | null> {
    const check = checkSocket(this.socketPath);
    if (!check.ok) {
      if (check.reason === "missing") return null;
      throw new TmuxError(`untrusted socket: ${check.reason}`, "TMUX_FAILED");
    }
    let server: TmuxServer | null;
    try {
      server = await identifyServer(this.exec, this.socketPath, check, await bootIdentity());
    } catch (err) {
      if (err instanceof TmuxError && err.code === "TMUX_NO_SERVER") return null;
      throw err;
    }
    if (!server) throw new TmuxError("unrecognised server identity", "TMUX_FAILED");
    const raw = (
      await this.exec(this.socketPath, ["show-options", "-sqv", SERVER_INSTANCE_OPTION])
    ).trim();
    return { ...server, instance: /^[0-9a-f-]{36}$/.test(raw) ? raw : null };
  }

  /** The session named `name`, by exact match, or null. Used to settle an uncertain create. */
  async findSession(name: string): Promise<`$${number}` | null> {
    if (!isManagedSessionName(name)) throw new Error("not a managed session name");
    try {
      const out = (
        await this.exec(this.socketPath, [
          "display-message",
          "-p",
          "-t",
          `=${name}:`,
          "#{session_id}",
        ])
      ).trim();
      return isSessionId(out) ? out : null;
    } catch (err) {
      if (err instanceof TmuxError && err.code === "TMUX_FAILED") return null;
      throw err;
    }
  }

  provision(opts: {
    sessionName: string;
    cwd: string;
    workspaceId: string;
    paneMarker: string;
  }): Promise<ProvisionedSession> {
    const run = this.provisionChain.then(() => this.provisionNow(opts));
    this.provisionChain = run.catch(() => {});
    return run;
  }

  private async provisionNow(opts: {
    sessionName: string;
    cwd: string;
    workspaceId: string;
    paneMarker: string;
  }): Promise<ProvisionedSession> {
    if (!isManagedSessionName(opts.sessionName)) throw new Error("not a managed session name");
    const problem = ensureSocketDir(this.socketPath);
    if (problem) throw new TmuxError(`unsafe socket directory: ${problem}`, "TMUX_FAILED");

    const existing = await this.identify();
    let exec = this.exec;
    let freshInstance: string | null = null;
    if (!existing) {
      writeFileSync(managedConfPath(this.socketPath), MANAGED_TMUX_CONF, { mode: 0o600 });
      exec = this.startExec;
      freshInstance = randomUUID();
    }
    const out = (
      await exec(this.socketPath, [
        "new-session",
        "-d",
        "-P",
        "-F",
        "#{session_id}|#{window_id}|#{pane_id}|#{pane_pid}",
        "-s",
        opts.sessionName,
        "-x",
        "200",
        "-y",
        "50",
        "-c",
        escapeFormat(opts.cwd),
        "--",
        ...directArgv(PLACEHOLDER_ARGV),
      ])
    ).trim();
    const [sid, wid, pid, ppid] = out.split("|");
    if (!isSessionId(sid) || !isWindowId(wid) || !isPaneId(pid) || !/^\d+$/.test(ppid ?? "")) {
      throw new TmuxError("unexpected new-session output", "TMUX_FAILED");
    }
    if (freshInstance) {
      await this.exec(this.socketPath, ["set-option", "-s", SERVER_INSTANCE_OPTION, freshInstance]);
    }
    await this.exec(this.socketPath, [
      "set-option",
      "-t",
      sid,
      WORKSPACE_MARKER_OPTION,
      opts.workspaceId,
    ]);
    await this.exec(this.socketPath, [
      "set-option",
      "-p",
      "-t",
      pid,
      PANE_MARKER_OPTION,
      opts.paneMarker,
    ]);

    const server = await this.identify();
    if (!server) throw new TmuxError("server gone after provisioning", "TMUX_NO_SERVER");
    return { server, sessionId: sid, windowId: wid, paneId: pid, panePid: Number(ppid) };
  }
}
