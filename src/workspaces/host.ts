import { readFileSync } from "fs";
import { WORKSPACE_PLATFORMS } from "./config";

export type HostUnsupportedReason = "UNSUPPORTED_PLATFORM" | "SERVICE_CGROUP";

export interface HostSupport {
  supported: boolean;
  reason?: HostUnsupportedReason;
  /**
   * Whether workspace processes outlive a streamer restart here. Nothing is
   * `verified` yet: the spec's gate is a pilot under the real launchd/systemd
   * deployment, which has not run.
   */
  persistence: "unverified" | "not_supported";
}

/**
 * The cgroup this process runs in, from `/proc/self/cgroup`: the v2 line
 * (`0::<path>`), else the v1 `name=systemd` one. Null when unreadable.
 */
export function parseCgroupPath(text: string): string | null {
  const lines = text.split("\n");
  const v2 = lines.find((l) => l.startsWith("0::"));
  if (v2) return v2.slice(3).trim() || null;
  const v1 = lines.find((l) => /^\d+:name=systemd:/.test(l));
  return v1 ? v1.slice(v1.indexOf(":", v1.indexOf(":") + 1) + 1).trim() || null : null;
}

/**
 * Linux: a streamer running as a systemd unit (`deploy-linux.sh` writes a user
 * service with the default `KillMode=control-group`) shares its cgroup with
 * every process it starts. tmux daemonizes, but stays in that cgroup, so
 * stopping or restarting the unit kills the workspace server and every pane in
 * it. That breaks the one promise workspaces make, so provisioning is refused
 * there rather than offered and silently lost on the next restart. An
 * interactive `serve` (a `session-N.scope` / `app-*.scope`) is allowed.
 *
 * macOS: tmux's `daemon()` leaves the launchd job's process group, which is
 * what launchd kills on stop, so it should survive. Unverified on hardware.
 */
export function hostSupport(
  platform: NodeJS.Platform = process.platform,
  readCgroup: () => string = () => readFileSync("/proc/self/cgroup", "utf8"),
): HostSupport {
  if (!WORKSPACE_PLATFORMS.includes(platform)) {
    return { supported: false, reason: "UNSUPPORTED_PLATFORM", persistence: "not_supported" };
  }
  if (platform === "linux") {
    let path: string | null = null;
    try {
      path = parseCgroupPath(readCgroup());
    } catch {}
    const leaf = path?.split("/").filter(Boolean).pop() ?? "";
    if (leaf.endsWith(".service")) {
      return { supported: false, reason: "SERVICE_CGROUP", persistence: "not_supported" };
    }
  }
  return { supported: true, persistence: "unverified" };
}
