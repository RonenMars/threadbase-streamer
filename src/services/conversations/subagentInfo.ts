import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { z } from "zod";

// A sub-agent has no PTY, so recent writes are the fallback signal. Claude's
// sidecar `finished` and an unanswered tool_use in the transcript override it.
export const SUBAGENT_ACTIVE_MS = 60_000;
// ponytail: an open tool call counts as active for at most this long, so a
// killed agent's dangling tool_use stops reading as live. Bash caps at 10 min;
// a nested agent can run longer and will read as finished until it writes.
export const SUBAGENT_TOOL_CALL_MAX_MS = 10 * 60_000;
// Claude marks a sidecar `finished` when a sub-agent's run ends while it waits
// on a background task (`sleep`, a build), and rewrites it when the task
// reports back. ponytail: the wait counts as live for at most this long, so an
// agent whose task never reports stops reading as running; a task that
// outlives it reads as finished until the agent writes again.
export const SUBAGENT_BG_WAIT_MAX_MS = 60 * 60_000;

const sidecar = z.object({
  agentType: z.string().optional(),
  description: z.string().optional(),
  name: z.string().optional(),
  finished: z.boolean().optional(),
});

/**
 * `finished` only when the Claude sidecar says so and the agent is not still
 * waiting on a background task (that reads `running`). `quiet` means no recent
 * write and no open tool call: Codex and Cursor have no sidecar, so they can
 * never read `finished`, and `quiet` is not proof the agent ended or failed.
 */
export type SubagentStatus = "running" | "finished" | "quiet";

export interface SubagentInfo {
  subagentType?: string;
  subagentDescription?: string;
  subagentName?: string;
  /**
   * False once the sidecar says `finished`. Otherwise true while the
   * transcript was written to within SUBAGENT_ACTIVE_MS, or while its last
   * tool call has no result yet (up to SUBAGENT_TOOL_CALL_MAX_MS).
   */
  subagentActive: boolean;
  /** Three-way form of `subagentActive`; `running` exactly when that is true. */
  subagentStatus: SubagentStatus;
}

type Block = { type?: string; id?: string; tool_use_id?: string; content?: unknown };

/**
 * Content of every `user` and `assistant` line. Claude also writes `attachment`
 * and `api-request*` records, hundreds of KB after a single tool result, so no
 * fixed tail window is sure to hold the line we need. Their copies of earlier
 * messages are skipped. A line that does not parse is skipped too.
 * ponytail: reads the whole transcript on each call; cache by mtime if large
 * sub-agent transcripts make the sub-agent list slow.
 */
async function messageContents(filePath: string): Promise<unknown[]> {
  const out: unknown[] = [];
  for (const l of (await readFile(filePath, "utf8")).split("\n")) {
    try {
      const line = JSON.parse(l) as { type?: string; message?: { content?: unknown } };
      if (line.type === "user" || line.type === "assistant") out.push(line.message?.content);
    } catch {}
  }
  return out;
}

/** True when the transcript holds a tool_use with no tool_result. */
async function hasOpenToolCall(filePath: string): Promise<boolean> {
  const uses = new Set<string>();
  const results = new Set<string>();
  for (const content of await messageContents(filePath)) {
    if (!Array.isArray(content)) continue;
    for (const b of content as Block[]) {
      if (b.type === "tool_use" && b.id) uses.add(b.id);
      if (b.type === "tool_result" && b.tool_use_id) results.add(b.tool_use_id);
    }
  }
  return [...uses].some((id) => !results.has(id));
}

const BG_LAUNCHED = /Command running in background with ID: (\w+)/;
const BG_REPORTED = /<task-id>(\w+)<\/task-id>/;

/**
 * True when the transcript holds a background Bash launch whose task id has no
 * `<task-id>` notification after it. Only Bash launches are recognised.
 */
async function hasPendingBackgroundTask(filePath: string): Promise<boolean> {
  const launched = new Set<string>();
  const reported = new Set<string>();
  for (const content of await messageContents(filePath)) {
    if (typeof content === "string") {
      const id = BG_REPORTED.exec(content)?.[1];
      if (id) reported.add(id);
    } else if (Array.isArray(content)) {
      for (const b of content as Block[]) {
        const text = b.type === "tool_result" && typeof b.content === "string" ? b.content : "";
        const id = BG_LAUNCHED.exec(text)?.[1];
        if (id) launched.add(id);
      }
    }
  }
  return [...launched].some((id) => !reported.has(id));
}

/** True while a Claude sidecar exists and has not been marked finished. */
export function isSubagentSidecarOpen(filePath: string): boolean {
  try {
    const raw = readFileSync(filePath.replace(/\.jsonl$/, ".meta.json"), "utf8");
    const parsed = sidecar.safeParse(JSON.parse(raw));
    return parsed.success && parsed.data.finished !== true;
  } catch {
    return false;
  }
}

/**
 * Label and liveness for a sub-agent row. Claude writes `agent-<id>.meta.json`
 * beside `agent-<id>.jsonl`; Codex and Cursor have no sidecar, so they get
 * liveness only. A missing or malformed sidecar is not an error: the row just
 * goes unlabelled.
 */
export async function readSubagentInfo(
  filePath: string,
  lastActivity: string,
  now = Date.now(),
): Promise<SubagentInfo> {
  const quietMs = now - new Date(lastActivity).getTime();
  const info: Omit<SubagentInfo, "subagentStatus"> = {
    subagentActive: quietMs < SUBAGENT_ACTIVE_MS,
  };
  let finished = false;
  try {
    const raw = await readFile(filePath.replace(/\.jsonl$/, ".meta.json"), "utf8");
    const parsed = sidecar.safeParse(JSON.parse(raw));
    if (parsed.success) {
      info.subagentType = parsed.data.agentType;
      info.subagentDescription = parsed.data.description;
      info.subagentName = parsed.data.name;
      finished = parsed.data.finished === true;
    }
  } catch {
    // no sidecar for this provider, or unreadable
  }
  if (finished) {
    info.subagentActive =
      quietMs < SUBAGENT_BG_WAIT_MAX_MS &&
      (await hasPendingBackgroundTask(filePath).catch(() => false));
  } else if (!info.subagentActive && quietMs < SUBAGENT_TOOL_CALL_MAX_MS) {
    info.subagentActive = await hasOpenToolCall(filePath).catch(() => false);
  }
  // Active wins: a finished sidecar still waiting on a background task is running.
  const subagentStatus: SubagentStatus = info.subagentActive
    ? "running"
    : finished
      ? "finished"
      : "quiet";
  return { ...info, subagentStatus };
}

/**
 * How many of these rows `readSubagentInfo` reports as active. A row quiet for
 * SUBAGENT_BG_WAIT_MAX_MS, the longest of its limits, is never active, so a
 * parent with hundreds of old sub-agents costs no file reads for them.
 */
export async function countActiveSubagents(
  rows: { filePath: string; lastActivity: string }[],
  now = Date.now(),
): Promise<number> {
  const recent = rows.filter(
    (r) => now - new Date(r.lastActivity).getTime() < SUBAGENT_BG_WAIT_MAX_MS,
  );
  const infos = await Promise.all(
    recent.map((r) => readSubagentInfo(r.filePath, r.lastActivity, now)),
  );
  return infos.filter((i) => i.subagentActive).length;
}
