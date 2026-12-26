import { runLsof } from "./codexRolloutOwner";

/**
 * PID → chat id for a Cursor CLI started outside the streamer.
 *
 * Cursor keeps no per-session record (`versions/<v>/.running/<pid>` holds only a
 * command name and a start time), so the evidence is the chat database the
 * process holds open: `~/.cursor/chats/<md5 of cwd>/<chat id>/store.db`. The
 * chat id also names the transcript under `~/.cursor/projects`, so it is the
 * conversation id the scanner indexes. Verified on cursor-agent 2026.12.04.
 * Undocumented, so anything unexpected is "no evidence", never a guess.
 */

const CHAT_STORE =
  /\/\.cursor\/chats\/[0-9a-f]{32}\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/store\.db$/gm;

/** Same bound as the Codex rollout lookup: discovery runs on list requests. */
const CURSOR_CHAT_FOR_PID_TIMEOUT_MS = 800;

export interface CursorChatForPidOptions {
  platform?: NodeJS.Platform;
  /** Injection point for tests; defaults to a bounded `lsof -p <pid>`. */
  run?: (args: string[], timeoutMs: number) => Promise<string>;
}

/**
 * The id of the one chat `pid` holds open, or null: no chat yet (before the first
 * prompt, or after `/new-chat`), more than one, or no way to look (Windows, lsof
 * missing/denied/slow, dead pid).
 */
export async function cursorChatForPid(
  pid: number,
  options: CursorChatForPidOptions = {},
): Promise<string | null> {
  if ((options.platform ?? process.platform) === "win32") return null;
  const run = options.run ?? runLsof;
  let stdout: string;
  try {
    // -a ANDs the selectors: only this pid's files.
    stdout = await run(["-a", "-p", String(pid), "-F", "n", "-w"], CURSOR_CHAT_FOR_PID_TIMEOUT_MS);
  } catch {
    return null;
  }
  // SQLite can hold several descriptors on one database, so count distinct ids.
  const ids = new Set([...stdout.matchAll(CHAT_STORE)].map((match) => match[1]));
  return ids.size === 1 ? [...ids][0] : null;
}
