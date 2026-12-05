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
import {
  checkProfileInput,
  PROFILE_ROLES,
  type ProfileInputProblem,
} from "../src/workspaces/launch-profiles";
import {
  type LaunchProfile,
  WORKSPACE_SCOPES,
  type WorkspaceScope,
} from "../src/workspaces/repository";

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

const PROFILE_PROBLEM_TEXT: Record<ProfileInputProblem, string> = {
  INVALID_ID: "Profile id must be 1-48 of a-z, 0-9 and '-', starting with a letter or digit.",
  INVALID_LABEL: "--label must be 1-80 characters with no control characters.",
  INVALID_ROLE: `--role must be one of: ${PROFILE_ROLES.join(", ")}.`,
  EXECUTABLE_NOT_ABSOLUTE: "The executable must be an absolute path (no PATH lookup, no shell).",
  EXECUTABLE_NOT_FOUND: "The executable does not exist or is not a file.",
  EXECUTABLE_NOT_RUNNABLE: "The executable is not executable by this user.",
  UNSAFE_ARGUMENT:
    "An argument contains a NUL byte, ends in ';' (tmux would split the command there) or is over 4 KiB.",
  TOO_MANY_ARGUMENTS: "At most 64 arguments.",
  INVALID_CWD: "--cwd must be a relative path inside the project, with no '..' or '.' segments.",
};

export interface ProfileAddDeps {
  log: WorkspacesCliLog;
  check?: typeof checkProfileInput;
  save: (
    input: Omit<LaunchProfile, "revision" | "createdAt" | "updatedAt" | "revokedAt">,
  ) => LaunchProfile;
}

/**
 * `tb-streamer workspaces profile add`: approve one executable + argv for
 * workspace panes. The only way a non-agent process can be launched; a phone
 * can name the profile, never what it runs. Re-adding an id is a new revision,
 * which un-approves every earlier one.
 */
export function runProfileAdd(
  id: string,
  command: string[],
  opts: { label: string; role: string; cwd?: string },
  deps: ProfileAddDeps,
): number {
  const [executable, ...args] = command;
  if (!executable) {
    deps.log.error("Give the command after the options: -- /absolute/executable [args...]");
    return 1;
  }
  const input = {
    id,
    label: opts.label.trim(),
    role: opts.role,
    executable,
    args,
    cwdSubdir: opts.cwd ?? "",
  };
  const checked = (deps.check ?? checkProfileInput)(input);
  if (!checked.ok) {
    deps.log.error(PROFILE_PROBLEM_TEXT[checked.problem]);
    return 1;
  }
  const saved = deps.save({
    ...input,
    role: input.role as LaunchProfile["role"],
    executableReal: checked.executableReal,
  });
  deps.log.info(
    `Approved profile ${saved.id} revision ${saved.revision} (${saved.label}, ${saved.role}). ` +
      "A paired device with a control grant can now launch it into a workspace pane. " +
      "It runs as you, with your files and credentials: only approve commands you trust.",
  );
  if (saved.revision > 1) {
    deps.log.info(
      "Earlier revisions are no longer launchable, and panes running them cannot be restarted.",
    );
  }
  return 0;
}
