import { locateExecutable } from "../src/platform";
import { parseTmuxVersion, TMUX_MIN_VERSION, tmuxVersionSupported } from "../src/tmux/client";
import {
  validSocketPath,
  WORKSPACE_PLATFORMS,
  type WorkspacesConfig,
  workspaceSocketPath,
  workspacesConfigPath,
} from "../src/workspaces/config";
import { hostSupport } from "../src/workspaces/host";
import { WORKSPACE_SCOPES, type WorkspaceScope } from "../src/workspaces/repository";

/**
 * `tb-streamer workspaces …`: the local half of tmux Workspaces. Grants are
 * made here, on the machine, never over the API and never for the shared key.
 */

export interface WorkspacesCliLog {
  info: (msg: string) => void;
  error: (msg: string) => void;
}

export interface WorkspacesSetupDeps {
  log: WorkspacesCliLog;
  platform?: NodeJS.Platform;
  locate?: (exe: string) => string | null;
  tmuxVersion?: (tmuxPath: string) => Promise<string>;
  write: (c: WorkspacesConfig) => void;
}

export async function runWorkspacesSetup(
  opts: { disable?: boolean; socket?: string },
  deps: WorkspacesSetupDeps,
): Promise<number> {
  const platform = deps.platform ?? process.platform;
  if (!WORKSPACE_PLATFORMS.includes(platform)) {
    deps.log.error("tmux Workspaces support macOS and Linux only.");
    return 1;
  }
  const socketPath = opts.socket ?? workspaceSocketPath();
  if (!validSocketPath(socketPath)) {
    deps.log.error("--socket must be an absolute path of at most 103 bytes.");
    return 1;
  }
  if (opts.disable) {
    deps.write({ enabled: false, tmuxPath: "", socketPath });
    deps.log.info("tmux Workspaces disabled. Running workspaces are not touched.");
    return 0;
  }
  const tmuxPath = (deps.locate ?? locateExecutable)("tmux");
  if (!tmuxPath) {
    deps.log.error("tmux not found on PATH. Nothing is installed automatically.");
    return 1;
  }
  if (deps.tmuxVersion) {
    const version = await deps.tmuxVersion(tmuxPath).catch(() => "");
    if (!tmuxVersionSupported(parseTmuxVersion(version))) {
      deps.log.error(
        `tmux ${version.trim() || "(unknown version)"} is too old; ${TMUX_MIN_VERSION.major}.${TMUX_MIN_VERSION.minor} or later is needed.`,
      );
      return 1;
    }
  }
  deps.write({ enabled: true, tmuxPath, socketPath });
  deps.log.info(
    `tmux Workspaces enabled (${workspacesConfigPath()}), server socket ${socketPath}.`,
  );
  if (platform === "linux") {
    deps.log.info(
      "Linux: a streamer running as a systemd service shares its cgroup with the workspace " +
        "server, so restarting the service would kill every workspace. Creating workspaces is " +
        "refused there until that deployment is validated; an interactive `serve` is allowed.",
    );
    const host = hostSupport(platform);
    if (!host.supported) deps.log.info(`This process reports: ${host.reason}.`);
  }
  deps.log.info(
    "It also needs the tmuxWorkspaces feature flag (THREADBASE_FEATURE_TMUX_WORKSPACES=1, or " +
      "feature_flags.tmuxWorkspaces in server.yaml), then a grant per device: " +
      "tb-streamer workspaces grant --device <id> --scope control",
  );
  return 0;
}

export function parseScopes(raw: string): WorkspaceScope[] | null {
  const scopes = raw.split(",").map((s) => s.trim());
  if (
    scopes.length === 0 ||
    !scopes.every((s) => (WORKSPACE_SCOPES as readonly string[]).includes(s))
  ) {
    return null;
  }
  return [...new Set(scopes)] as WorkspaceScope[];
}
