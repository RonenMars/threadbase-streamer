import { buildFlagArgs, type ClaudeFlagValues, withAdditionalDirs } from "../claude-flags";
import {
  type CLAUDE_CODE_PROVIDER,
  CODEX_CLI_PROVIDER,
  COPILOT_PROVIDER,
  CURSOR_PROVIDER,
  coerceProviderForRunner,
} from "../providers";
import type { ManagedSession } from "../types";

export type HandoffSession = Pick<
  ManagedSession,
  "provider" | "projectPath" | "additionalPaths" | "model" | "effort"
>;

/**
 * The agent's own resume argv (executable excluded) for a person at a
 * terminal. Mirrors each runner's resume argv minus what exists only for the
 * streamer's PTY: Claude's `--settings` (streamer hooks), `--permission-mode`
 * (the person answers prompts) and the free-form extra args (which can re-add
 * either); Codex's `--no-alt-screen` (for the screen scraper).
 */
export function handoffArgv(
  session: HandoffSession,
  resumeId: string,
  claudeFlags: ClaudeFlagValues | undefined,
): string[] {
  const p = session.projectPath;
  switch (coerceProviderForRunner(session.provider)) {
    case CODEX_CLI_PROVIDER:
      return [
        "resume",
        resumeId,
        "--cd",
        p,
        ...(session.additionalPaths ?? []).flatMap((d) => ["--add-dir", d]),
      ];
    case CURSOR_PROVIDER:
      return ["--workspace", p, "--trust", `--resume=${resumeId}`];
    case COPILOT_PROVIDER:
      return [
        "-C",
        p,
        `--resume=${resumeId}`,
        ...(session.model ? ["--model", session.model] : []),
      ];
    default:
      return [
        "--resume",
        resumeId,
        ...(session.model ? ["--model", session.model] : []),
        ...(session.effort ? ["--effort", session.effort] : []),
        ...buildFlagArgs(withAdditionalDirs(claudeFlags, session.additionalPaths)),
      ];
  }
}

/**
 * The agent's own argv (executable excluded) for a NEW conversation at a
 * terminal: `handoffArgv`'s fresh-start counterpart, with the same omissions.
 * Only Claude and Codex: those are the providers whose conversation id a
 * terminal launch can be bound to by exact process evidence afterwards
 * (Claude's `~/.claude/sessions/<pid>.json`, Codex's open rollout).
 *
 * Claude gets `--session-id` exactly as the streamer's own PTY start does, so
 * the transcript name is known before the first prompt; it is still bound only
 * once the session registry confirms it.
 */
export function freshTerminalArgv(
  session: HandoffSession & { provider: typeof CLAUDE_CODE_PROVIDER | typeof CODEX_CLI_PROVIDER },
  claudeSessionId: string | undefined,
  claudeFlags: ClaudeFlagValues | undefined,
): string[] {
  if (session.provider === CODEX_CLI_PROVIDER) {
    return [
      "--cd",
      session.projectPath,
      ...(session.additionalPaths ?? []).flatMap((d) => ["--add-dir", d]),
    ];
  }
  return [
    ...(claudeSessionId ? ["--session-id", claudeSessionId] : []),
    ...(session.model ? ["--model", session.model] : []),
    ...(session.effort ? ["--effort", session.effort] : []),
    ...buildFlagArgs(withAdditionalDirs(claudeFlags, session.additionalPaths)),
  ];
}
