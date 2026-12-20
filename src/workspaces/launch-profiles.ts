import { accessSync, constants, realpathSync, statSync } from "fs";
import { isAbsolute, join, relative, sep } from "path";
import { directArgv } from "../tmux/client";
import type { LaunchProfile } from "./repository";
import { PANE_ROLES, type PaneRole } from "./types";

/**
 * Locally approved launch profiles (spec §6.4).
 *
 * A profile is the only way a workspace pane runs a non-agent program, and it
 * is made on the machine (`tb-streamer workspaces profile add`), never over
 * the API: a remote request names a profile id and the revision it was shown,
 * nothing else. Approving one is trusting that executable, its arguments and
 * whatever project code it runs; `npm run dev` is not harmless.
 */

export const PROFILE_ID = /^[a-z0-9][a-z0-9-]{0,47}$/;
export const MAX_PROFILE_ARGS = 64;
export const MAX_PROFILE_ARG_BYTES = 4096;

/** Roles a profile may launch. Agents go through the provider path; the placeholder is ours. */
export const PROFILE_ROLES = PANE_ROLES.filter(
  (r): r is Exclude<PaneRole, "placeholder" | "agent"> => r !== "placeholder" && r !== "agent",
);

export type ProfileInputProblem =
  | "INVALID_ID"
  | "INVALID_LABEL"
  | "INVALID_ROLE"
  | "EXECUTABLE_NOT_ABSOLUTE"
  | "EXECUTABLE_NOT_FOUND"
  | "EXECUTABLE_NOT_RUNNABLE"
  | "UNSAFE_ARGUMENT"
  | "TOO_MANY_ARGUMENTS"
  | "INVALID_CWD";

/**
 * A cwd scope is relative to the workspace's project path: '' (the root) or
 * a plain relative path with no `..`, `.` or empty segment. Symlinks are
 * resolved at launch, against the live tree, by `resolveProfileCwd`.
 */
export function validCwdSubdir(sub: string): boolean {
  if (sub === "") return true;
  if (isAbsolute(sub) || sub.includes("\u0000") || sub.includes("\\")) return false;
  return sub.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

export interface ProfileInput {
  id: string;
  label: string;
  role: string;
  executable: string;
  args: string[];
  cwdSubdir: string;
}

/** Checks a profile before it is approved; returns its realpath'd executable. */
export function checkProfileInput(
  input: ProfileInput,
): { ok: true; executableReal: string } | { ok: false; problem: ProfileInputProblem } {
  if (!PROFILE_ID.test(input.id)) return { ok: false, problem: "INVALID_ID" };
  const label = input.label.trim();
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting them is the point
  if (!label || label.length > 80 || /[\u0000-\u001f\u007f-\u009f]/.test(label)) {
    return { ok: false, problem: "INVALID_LABEL" };
  }
  if (!(PROFILE_ROLES as readonly string[]).includes(input.role)) {
    return { ok: false, problem: "INVALID_ROLE" };
  }
  if (!isAbsolute(input.executable)) return { ok: false, problem: "EXECUTABLE_NOT_ABSOLUTE" };
  if (input.args.length > MAX_PROFILE_ARGS) return { ok: false, problem: "TOO_MANY_ARGUMENTS" };
  if (input.args.some((a) => Buffer.byteLength(a, "utf8") > MAX_PROFILE_ARG_BYTES)) {
    return { ok: false, problem: "UNSAFE_ARGUMENT" };
  }
  try {
    directArgv([input.executable, ...input.args]);
  } catch {
    return { ok: false, problem: "UNSAFE_ARGUMENT" };
  }
  if (!validCwdSubdir(input.cwdSubdir)) return { ok: false, problem: "INVALID_CWD" };
  let executableReal: string;
  try {
    executableReal = realpathSync(input.executable);
    if (!statSync(executableReal).isFile()) return { ok: false, problem: "EXECUTABLE_NOT_FOUND" };
  } catch {
    return { ok: false, problem: "EXECUTABLE_NOT_FOUND" };
  }
  try {
    accessSync(executableReal, constants.X_OK);
  } catch {
    return { ok: false, problem: "EXECUTABLE_NOT_RUNNABLE" };
  }
  return { ok: true, executableReal };
}

export type ProfileRefusal =
  | "PROFILE_UNKNOWN"
  | "PROFILE_REVOKED"
  | "PROFILE_REVISION_CHANGED"
  | "EXECUTABLE_CHANGED";

/**
 * Whether `profile` may launch at `revision` now. The executable's realpath
 * must still be the one approved: a symlink retargeted since (an upgrade, a
 * swapped binary) is not what the user approved.
 */
export function approvedForLaunch(
  profile: LaunchProfile | null,
  revision: number,
  realpath: (p: string) => string = realpathSync,
): { ok: true; argv: string[] } | { ok: false; reason: ProfileRefusal } {
  if (!profile) return { ok: false, reason: "PROFILE_UNKNOWN" };
  if (profile.revokedAt != null) return { ok: false, reason: "PROFILE_REVOKED" };
  if (profile.revision !== revision) return { ok: false, reason: "PROFILE_REVISION_CHANGED" };
  let real: string;
  try {
    real = realpath(profile.executable);
  } catch {
    return { ok: false, reason: "EXECUTABLE_CHANGED" };
  }
  if (real !== profile.executableReal) return { ok: false, reason: "EXECUTABLE_CHANGED" };
  return { ok: true, argv: [profile.executable, ...profile.args] };
}

/**
 * The directory a profile starts in: its subdir of the workspace's project
 * path, with symlinks resolved, and still inside the project. Null when it
 * does not exist, is not a directory, or a symlink leads out of the project.
 */
export function resolveProfileCwd(projectPath: string, cwdSubdir: string): string | null {
  if (!validCwdSubdir(cwdSubdir)) return null;
  try {
    const root = realpathSync(projectPath);
    const dir = realpathSync(cwdSubdir ? join(projectPath, cwdSubdir) : projectPath);
    const rel = relative(root, dir);
    if (rel.startsWith(`..${sep}`) || rel === ".." || isAbsolute(rel)) return null;
    return statSync(dir).isDirectory() ? dir : null;
  } catch {
    return null;
  }
}

/** What `GET /api/workspace-profiles` shows: no executable path, no argv (spec §8.1). */
export function profileSummary(p: LaunchProfile) {
  return { id: p.id, revision: p.revision, label: p.label, role: p.role };
}
