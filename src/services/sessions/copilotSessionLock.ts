import { readdir, readFile, stat } from "fs/promises";
import { homedir } from "os";
import { join } from "path";
import { CLAUDE_REGISTRY_START_SLACK_MS, UUID } from "./processSessionIds";

/**
 * The session an interactive Copilot CLI process has open, from
 * `<session-state>/<sessionId>/inuse.<pid>.lock` (content `<pid>\n`, seen on
 * 1.0.124; undocumented). The directory name is the `sessionId` the scanner
 * indexes.
 *
 * Null when there is nothing exact to say: no lock, an unknown process start, a
 * lock older than the process (a killed process leaves its lock behind and the
 * pid can be reused), or two sessions held by one pid. `/new` keeps the previous
 * session open beside the new one, and no file says which is on screen.
 */
export async function copilotSessionForPid(
  pid: number,
  processStartedAt?: Date,
  sessionStateDir = join(process.env.COPILOT_HOME || join(homedir(), ".copilot"), "session-state"),
): Promise<string | null> {
  if (!processStartedAt) return null;
  const earliest = processStartedAt.getTime() - CLAUDE_REGISTRY_START_SLACK_MS;
  let names: string[];
  try {
    names = await readdir(sessionStateDir);
  } catch {
    return null;
  }
  const held = await Promise.all(
    names
      .filter((name) => UUID.test(name))
      .map(async (name) => {
        const lock = join(sessionStateDir, name, `inuse.${pid}.lock`);
        try {
          if ((await stat(lock)).mtimeMs < earliest) return null;
          return (await readFile(lock, "utf-8")).trim() === String(pid) ? name : null;
        } catch {
          return null;
        }
      }),
  );
  const matches = held.filter((id) => id !== null);
  return matches.length === 1 ? matches[0] : null;
}
