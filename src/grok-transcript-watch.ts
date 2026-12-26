import { existsSync, readdirSync } from "fs";
import { homedir } from "os";
import { join } from "path";

const AGENT_HOST_RE = /[\\/]agent-host[\\/]/;
const TRANSCRIPTS_RE = /[\\/]agent-transcripts[\\/]/;
const COMPACTION_RE = /[\\/]compaction[\\/]/;
const SESSIONS_RE = /[\\/]sessions[\\/]/;
const UPDATES_RE = /[\\/]updates\.jsonl$/i;

/** `$GROK_HOME` or `~/.grok`. Empty array is a caller choice, not this default. */
export function defaultGrokRoots(): string[] {
  const home = process.env.GROK_HOME?.trim();
  return [home && home.length > 0 ? home : join(homedir(), ".grok")];
}

export function isGrokAgentTranscriptPath(filePath: string): boolean {
  return (
    AGENT_HOST_RE.test(filePath) && TRANSCRIPTS_RE.test(filePath) && !COMPACTION_RE.test(filePath)
  );
}

export function isGrokLegacyUpdatesPath(filePath: string): boolean {
  return SESSIONS_RE.test(filePath) && UPDATES_RE.test(filePath) && !AGENT_HOST_RE.test(filePath);
}

export function isGrokHistoryPath(filePath: string): boolean {
  return isGrokAgentTranscriptPath(filePath) || isGrokLegacyUpdatesPath(filePath);
}

/**
 * Watch only Grok transcript folders. Recursive watch on `~/.grok` also sees
 * `session.sqlite` and agent-host blobs.
 *
 * 2.x: `<root>/agent-host/projects/<slug>/agent-transcripts`
 * 1.x leftover: `<root>/sessions`
 */
export function listGrokTranscriptWatchDirs(roots: readonly string[]): string[] {
  const dirs: string[] = [];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    const projects = join(root, "agent-host", "projects");
    if (existsSync(projects)) {
      try {
        for (const slug of readdirSync(projects, { withFileTypes: true })) {
          if (!slug.isDirectory()) continue;
          const transcripts = join(projects, slug.name, "agent-transcripts");
          if (existsSync(transcripts)) dirs.push(transcripts);
        }
      } catch {
        /* unreadable projects dir */
      }
    }
    const sessions = join(root, "sessions");
    if (existsSync(sessions)) dirs.push(sessions);
  }
  return dirs;
}

/**
 * Locate `<id>/<id>.jsonl` under grokRoots without using Cursor `cursorRoots`.
 * Session ids are unique; walk every project slug rather than guessing cwd.
 */
export function findGrokTranscriptFile(roots: readonly string[], sessionId: string): string | null {
  if (!sessionId) return null;
  for (const root of roots) {
    const projects = join(root, "agent-host", "projects");
    if (!existsSync(projects)) continue;
    let slugs: string[];
    try {
      slugs = readdirSync(projects, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name);
    } catch {
      continue;
    }
    for (const slug of slugs) {
      const filePath = join(projects, slug, "agent-transcripts", sessionId, `${sessionId}.jsonl`);
      if (existsSync(filePath)) return filePath;
    }
  }
  return null;
}
