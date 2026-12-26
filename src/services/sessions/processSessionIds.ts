import { open, readdir, readFile, stat } from "fs/promises";
import { join } from "path";
import { defaultClaudeConfigDir } from "../../claude-accounts/resolve";
import { runLsof } from "./codexRolloutOwner";

/**
 * Exact PID → session-id lookups for agent processes started outside the
 * streamer.
 *
 * Discovery used to learn a conversation id only from argv (`claude --resume
 * <id>`, `codex resume <uuid>`), so a plain `claude` or `codex` typed in a
 * terminal — the common case — had no id and was never listed. Matching by
 * working directory cannot replace it: three sessions in one folder share it,
 * and a wrong pairing would let terminate/adopt act on the wrong conversation.
 * Every lookup here is exact or returns null.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ─── Claude: ~/.claude/sessions/<pid>.json ──────────────────────────────────
//
// Claude Code keeps a live registry keyed by its own pid (seen on 2.1.287):
//   { "pid": 120, "sessionId": "<uuid>", "cwd": "...", "kind": "interactive",
//     "entrypoint": "claude", "name": "...", "startedAt": <epoch ms>,
//     "procStart": "447", "status": "busy", "statusUpdatedAt": <epoch ms>, ... }
// `procStart` is field 22 of /proc/<pid>/stat on Linux (start time in clock
// ticks since boot), which pins the entry to one process exactly.
// It is an internal implementation detail, not a documented API, so it is read
// defensively and any shape it does not recognise is "no evidence", never an
// error: discovery falls back to argv exactly as before.

/** The `status` values seen in the registry; anything else is dropped. */
export type ClaudeRegistryStatus = "idle" | "busy" | "shell" | "waiting";
const REGISTRY_STATUSES: ReadonlySet<unknown> = new Set<ClaudeRegistryStatus>([
  "idle",
  "busy",
  "shell",
  "waiting",
]);

export interface ClaudeRegistryEntry {
  pid: number;
  sessionId: string;
  /** Claude's own turn state; only present together with `statusUpdatedAt`. */
  status?: ClaudeRegistryStatus;
  statusUpdatedAt?: number;
  cwd?: string;
  name?: string;
  /** `user` once the name was set with /rename, else `derived`. */
  nameSource?: string;
  /** Epoch ms the current name was set. */
  nameSince?: number;
  kind?: string;
  startedAt?: number;
  /** The peer inbox socket other sessions message this one through. */
  messagingSocketPath?: string;
  peerProtocol?: number;
}

/**
 * How far before the live process's start a registry entry may claim to have
 * started. A dead process's file can outlive it, and its pid can be reused by a
 * new `claude` that has not written its own entry yet; that stale entry names
 * an older start. Generous, because `ps lstart` has one-second resolution and
 * Claude records its start a little after exec.
 */
export const CLAUDE_REGISTRY_START_SLACK_MS = 60_000;

/**
 * Validate one registry file's contents for the process it is named after.
 * `processStartedAt` is the OS's start time for that pid, when known.
 */
export function parseClaudeRegistryEntry(
  raw: string,
  pid: number,
  processStartedAt?: Date,
  procStartTicks?: string,
): ClaudeRegistryEntry | null {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof data !== "object" || data === null) return null;
  const d = data as Record<string, unknown>;

  // The file is named by pid, but the content is what Claude asserts; a
  // mismatch means the file is not what we think it is.
  if (d.pid !== pid) return null;
  if (typeof d.sessionId !== "string" || !UUID.test(d.sessionId)) return null;

  // Exact where available: a different start tick is a different process.
  if (procStartTicks != null && typeof d.procStart === "string" && d.procStart !== procStartTicks) {
    return null;
  }

  const startedAt = typeof d.startedAt === "number" ? d.startedAt : undefined;
  if (
    startedAt != null &&
    processStartedAt != null &&
    startedAt < processStartedAt.getTime() - CLAUDE_REGISTRY_START_SLACK_MS
  ) {
    return null;
  }

  const hasStatus = REGISTRY_STATUSES.has(d.status) && Number.isFinite(d.statusUpdatedAt);

  return {
    pid,
    sessionId: d.sessionId,
    ...(hasStatus && {
      status: d.status as ClaudeRegistryStatus,
      statusUpdatedAt: d.statusUpdatedAt as number,
    }),
    ...(typeof d.cwd === "string" && d.cwd && { cwd: d.cwd }),
    ...(typeof d.name === "string" && d.name && { name: d.name }),
    ...(typeof d.nameSource === "string" && d.nameSource && { nameSource: d.nameSource }),
    ...(Number.isFinite(d.nameSince) && { nameSince: d.nameSince as number }),
    ...(typeof d.kind === "string" && { kind: d.kind }),
    ...(typeof d.messagingSocketPath === "string" &&
      d.messagingSocketPath && { messagingSocketPath: d.messagingSocketPath }),
    ...(Number.isFinite(d.peerProtocol) && { peerProtocol: d.peerProtocol as number }),
    ...(startedAt != null && { startedAt }),
  };
}

export interface ReadClaudeRegistryOptions {
  configDir?: string;
  processStartedAt?: Date;
  /** Injection point for tests. */
  read?: (path: string) => Promise<string>;
}

/** Field 22 of /proc/<pid>/stat, or undefined off Linux / when unreadable. */
export function procStartFromStat(stat: string): string | undefined {
  // comm (field 2) is parenthesised and may contain spaces; count from after it.
  const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  // rest[0] is field 3, so field 22 is rest[19].
  const ticks = rest[19];
  return ticks && /^\d+$/.test(ticks) ? ticks : undefined;
}

/** The registry entry for a live Claude pid, or null when there is none to trust. */
export async function readClaudeSessionRegistry(
  pid: number,
  options: ReadClaudeRegistryOptions = {},
): Promise<ClaudeRegistryEntry | null> {
  const path = join(options.configDir ?? defaultClaudeConfigDir(), "sessions", `${pid}.json`);
  const read = options.read ?? ((p: string) => readFile(p, "utf-8"));
  let raw: string;
  try {
    raw = await read(path);
  } catch {
    // Absent (older Claude Code, or a process that has not written it yet).
    return null;
  }
  let ticks: string | undefined;
  try {
    ticks = procStartFromStat(await read(`/proc/${pid}/stat`));
  } catch {
    // Not Linux, or not readable: the start-time slack check still applies.
  }
  return parseClaudeRegistryEntry(raw, pid, options.processStartedAt, ticks);
}

// ─── Codex: the rollout a pid holds open ────────────────────────────────────
//
// Codex keeps its rollout JSONL open for the life of the session, and the
// rollout's filename ends in the session uuid — the same open-handle evidence
// `findRolloutOwner` uses in the other direction (rollout → pid).

/** Per-pid lsof is cheap, but discovery runs on list requests: bound it. */
export const CODEX_ROLLOUT_FOR_PID_TIMEOUT_MS = 800;

const ROLLOUT_NAME =
  /(?:^|[\\/])rollout-[^\\/]*?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

/** Rollouts named by `lsof -F n` output (uuid and path), distinct by uuid, in file order. */
export function parseLsofRollouts(stdout: string): { id: string; path: string }[] {
  const found: { id: string; path: string }[] = [];
  for (const line of stdout.split("\n")) {
    if (!line.startsWith("n")) continue;
    const path = line.slice(1).trim();
    const id = path.match(ROLLOUT_NAME)?.[1]?.toLowerCase();
    if (id && !found.some((r) => r.id === id)) found.push({ id, path });
  }
  return found;
}

export interface CodexRolloutForPidOptions {
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  /** Injection point for tests; defaults to a bounded `lsof -p <pid>`. */
  run?: (args: string[], timeoutMs: number) => Promise<string>;
}

/**
 * The session uuid and path of the one rollout `pid` holds open, or null: no
 * evidence (Windows, lsof missing/denied/slow, nothing open) or ambiguity (more
 * than one rollout open, which a standalone TUI does not do).
 */
export async function codexRolloutForPid(
  pid: number,
  options: CodexRolloutForPidOptions = {},
): Promise<{ id: string; path: string } | null> {
  if ((options.platform ?? process.platform) === "win32") return null;
  const run = options.run ?? runLsof;
  let stdout: string;
  try {
    // -a ANDs the selectors: only this pid's regular files.
    stdout = await run(
      ["-a", "-p", String(pid), "-F", "n", "-w"],
      options.timeoutMs ?? CODEX_ROLLOUT_FOR_PID_TIMEOUT_MS,
    );
  } catch {
    return null;
  }
  const rollouts = parseLsofRollouts(stdout);
  return rollouts.length === 1 ? rollouts[0] : null;
}

// ─── Claude teammates: the transcript that names the agent ──────────────────
//
// A teammate (`claude --agent-id … --agent-name … --team-name …`, spawned by a
// lead session) writes no ~/.claude/sessions/<pid>.json, and its argv names no
// session — `--parent-session-id` is the LEAD's. What it does write is its own
// transcript, whose lines carry the agentName and teamName it was launched
// with, so that is the exact evidence. The working directory only picks which
// project folder to look in; it is never the identity.

/** Transcript lines are read from the head: the agent fields sit on the first records. */
const TEAMMATE_HEAD_BYTES = 64 * 1024;

export interface FindTeammateOptions {
  configDir?: string;
  /** OS start time of the process; a transcript last written before it is someone else's. */
  processStartedAt?: Date;
}

/** Claude names a project's folder by replacing every non-alphanumeric character. */
export function projectFolderName(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

async function headCarriesAgent(
  file: string,
  agentName: string,
  teamName: string,
): Promise<boolean> {
  const handle = await open(file, "r");
  try {
    const buf = Buffer.alloc(TEAMMATE_HEAD_BYTES);
    const { bytesRead } = await handle.read(buf, 0, TEAMMATE_HEAD_BYTES, 0);
    // The last line may be cut off at the buffer edge; a failed parse is no evidence.
    const lines = buf.toString("utf-8", 0, bytesRead).split("\n");
    for (const line of lines) {
      try {
        const rec = JSON.parse(line) as { agentName?: unknown; teamName?: unknown };
        if (rec.agentName === agentName && rec.teamName === teamName) return true;
      } catch {
        // Not a JSON line: no evidence either way.
      }
    }
    return false;
  } finally {
    await handle.close();
  }
}

/**
 * The session id of the teammate named `agentName` in `teamName`, or null.
 * Exact or nothing: two transcripts claiming the same agent and team is
 * ambiguous and answers null rather than a guess.
 */
export async function findTeammateSessionId(
  cwd: string,
  agentName: string,
  teamName: string,
  options: FindTeammateOptions = {},
): Promise<string | null> {
  const dir = join(
    options.configDir ?? defaultClaudeConfigDir(),
    "projects",
    projectFolderName(cwd),
  );
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return null;
  }
  const since = options.processStartedAt?.getTime() ?? 0;
  const matches: string[] = [];
  for (const name of names) {
    const id = name.endsWith(".jsonl") ? name.slice(0, -".jsonl".length) : null;
    if (!id || !UUID.test(id)) continue;
    try {
      const file = join(dir, name);
      if ((await stat(file)).mtimeMs < since) continue;
      if (await headCarriesAgent(file, agentName, teamName)) matches.push(id);
    } catch {
      // Unreadable or vanished: skip it.
    }
  }
  return matches.length === 1 ? matches[0] : null;
}
