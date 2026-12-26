import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { ptyHostLogPath } from "../lifecycle/constants";
import type { HostTransport } from "./protocol";
import { connectToHost, hostSocketPath } from "./socket";

/**
 * Start a pty-host, or attach to the one already running (plan Phase 6b).
 *
 * The streamer calls this at boot when the `ptyHost` feature flag is enabled.
 */

/**
 * How long to wait for a freshly-spawned host to accept a connection. 5 s was
 * too tight: a host spawned at boot once took 28 s to listen.
 */
const HOST_READY_TIMEOUT_MS = 15_000;
const HOST_POLL_INTERVAL_MS = 50;

export interface SpawnHostOptions {
  instanceId: string;
  /** argv[1] for the child — the CLI entry point. Defaults to this process's. */
  entryPoint?: string;
  timeoutMs?: number;
  /** Runner flags the host's own session manager must honour. */
  features?: HostFeatures;
}

/** The flags that change which runner the host builds, passed as `--feature id=bool`. */
export type HostFeatures = { codexAppServer?: boolean; claudeTurnHooks?: boolean };

/**
 * Connect to the host for this instance, spawning it if none is listening.
 *
 * Attach-first rather than spawn-first: the host outliving the streamer is the
 * feature, so the common case after a restart is that one is already there.
 */
export async function connectOrSpawnHost(options: SpawnHostOptions): Promise<HostTransport> {
  const socketPath = hostSocketPath(options.instanceId);

  try {
    return await connectToHost(socketPath);
  } catch {
    // Nothing listening — ours to start.
  }

  spawnDetachedHost(socketPath, options.entryPoint, options.features);

  // Poll rather than wait on a ready signal: the child's stdio is discarded, so
  // there is no channel to signal on. The socket accepting a connection is the
  // only readiness fact that actually matters to the caller.
  const deadline = Date.now() + (options.timeoutMs ?? HOST_READY_TIMEOUT_MS);
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      return await connectToHost(socketPath);
    } catch (err) {
      lastError = err;
      await new Promise((r) => setTimeout(r, HOST_POLL_INTERVAL_MS));
    }
  }
  throw new Error(
    `pty-host did not accept a connection on ${socketPath} within ${options.timeoutMs ?? HOST_READY_TIMEOUT_MS}ms` +
      (lastError instanceof Error ? `: ${lastError.message}` : ""),
  );
}

/**
 * Wait until nothing answers on this instance's socket.
 *
 * A host acknowledges `shutdown-host` before it closes its listener, so a
 * reconnect sent straight after the acknowledgement reaches the host that is on
 * its way out and is dropped (measured: 40 of 40 at 0.05–0.2 ms, none at 1 ms).
 * Each probe is closed at once, because the host only exits when its last
 * connection ends. Gives up quietly: the caller's connect then fails as before.
 */
export async function waitForHostToStop(
  instanceId: string,
  timeoutMs = HOST_READY_TIMEOUT_MS,
): Promise<void> {
  const socketPath = hostSocketPath(instanceId);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      (await connectToHost(socketPath)).close();
    } catch {
      return;
    }
    await new Promise((r) => setTimeout(r, HOST_POLL_INTERVAL_MS));
  }
}

/**
 * Spawn the host so it survives this process.
 *
 * Three properties, each load-bearing:
 *
 *  - `detached` puts it in its own process group, so a Ctrl-C or a group kill
 *    aimed at the streamer does not take the agents with it.
 *  - Its stdin is ignored and its stdout/stderr are a log file it opens itself,
 *    so it holds none of our descriptors. A child that inherited our stdout
 *    keeps a pipe open that the parent's exit cannot close, and on POSIX would
 *    also receive our terminal's SIGHUP — which is precisely the hangup this
 *    whole feature exists to avoid. A file is not a pipe: nothing waits on it.
 *  - `unref()` removes it from our event loop, so the streamer can exit while
 *    the host keeps running.
 */
export function spawnDetachedHost(
  socketPath: string,
  entryPoint?: string,
  features: HostFeatures = {},
): void {
  // Without a log the host cannot explain a reap or an exit. If the file cannot
  // be opened, the host still starts, silent as before.
  let logFd: number | undefined;
  try {
    const logPath = ptyHostLogPath();
    mkdirSync(dirname(logPath), { recursive: true });
    logFd = openSync(logPath, "a");
  } catch {
    logFd = undefined;
  }
  try {
    const child = spawn(
      process.execPath,
      [
        entryPoint ?? process.argv[1],
        "pty-host",
        "--socket",
        socketPath,
        ...Object.entries(features).flatMap(([id, on]) => ["--feature", `${id}=${on === true}`]),
      ],
      {
        detached: true,
        stdio: logFd === undefined ? "ignore" : ["ignore", logFd, logFd],
      },
    );
    child.unref();
  } finally {
    if (logFd !== undefined) closeSync(logFd);
  }
}
