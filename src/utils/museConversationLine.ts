/**
 * Muse Code session log → Claude-shaped conversation lines.
 *
 * Muse writes one append-only event log per session, created when the session
 * opens. Chat is a small part of it: prompts are `runtime.user_intent.accepted`
 * records, and replies and tool use are `run` events inside `runtime.session`
 * records. The format is Muse's own and undocumented (captured on CLI 1.5.5),
 * so a chat record whose shape moved is reported as `unknown`, never dropped
 * silently.
 */

import type { Conversation, ConversationMessage } from "@threadbase-sh/scanner";
import { existsSync } from "fs";
import { readFile } from "fs/promises";
import { homedir } from "os";
import { basename, join } from "path";
import { MUSE_PROVIDER } from "../providers";
import type { NormalizeResult } from "../services/providers/capabilities";
import { toClaudeShapedLine } from "./claudeShapedLine";

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DAY_MS = 86_400_000;

/** Record families that carry no chat, apart from the records read below. */
const KNOWN_FAMILY = /^(runtime|session|run|approval_wait|tool_batch|reminder)\./;

/** `run` events that carry no chat. Chat arrives as `run` events, so a new one is worth hearing about. */
const SILENT_RUN_EVENTS = new Set([
  "started",
  "context_block_diagnostic",
  "model_request_configured",
  "provider_request_options_configured",
  "model_input_trace_recorded",
  "task_stream_linked",
  "model_response_created",
  "reasoning_summary_delta",
  "reasoning_summary_committed",
  "reasoning_committed",
  "goal_usage_attribution",
  "model_completed",
  "memory_reminder_child_session_linked",
  "reminder_proposal",
  "reminder_reconciler_outcome",
  "resource_usage_sampled",
  "terminal",
  "inbox_item_queued",
  "inbox_item_drained",
  "user_input_prompt_requested",
  "user_input_prompt_settled",
]);

type MuseRead =
  | { kind: "message"; message: ConversationMessage & { uuid: string } }
  | { kind: "ignored" | "unknown"; reason: string };

function parseJson(text: unknown): any {
  try {
    return JSON.parse(text as string);
  } catch {
    return null;
  }
}

const isFraming = (entry: any) => Boolean(entry?.retained_frame || entry?.retained_marker);

/** True for a Muse log line. Its framing lines carry no `payload_type` and can be a whole read. */
export function isMuseLogLine(line: string): boolean {
  const entry = parseJson(line);
  return typeof entry?.payload_type === "string" || isFraming(entry);
}

function toolResult(result: any): { block: any; ok: boolean } {
  const parsed = parseJson(result?.text);
  return {
    ok: typeof result?.tool_call_id === "string" && typeof result.text === "string",
    block: {
      toolUseId: result?.tool_call_id,
      type: "generic",
      // A shell result is JSON around the program's output; other tools' text is served as is.
      content: { text: typeof parsed?.output === "string" ? parsed.output : result?.text },
      isError: typeof parsed?.exit_code === "number" && parsed.exit_code !== 0,
    },
  };
}

function readMuseLine(line: string): MuseRead {
  const entry = parseJson(line);
  if (!entry || typeof entry !== "object") {
    return { kind: "unknown", reason: "line is not a JSON object" };
  }
  if (isFraming(entry)) {
    return { kind: "ignored", reason: "log framing" };
  }
  const { payload_type: type, payload } = entry;
  const moved: MuseRead = { kind: "unknown", reason: `unexpected ${type} shape` };
  const message = (role: "user" | "assistant", fields: Partial<ConversationMessage>): MuseRead => {
    if (typeof entry.id !== "string" || typeof entry.recorded_at !== "number") return moved;
    // Microseconds since the epoch.
    const timestamp = new Date(entry.recorded_at / 1000).toISOString();
    return { kind: "message", message: { role, text: "", uuid: entry.id, timestamp, ...fields } };
  };

  if (type === "runtime.user_intent.accepted") {
    if (payload?.surface !== "main" || payload.semantic_kind?.kind !== "chat") {
      return { kind: "ignored", reason: "not a prompt in the main conversation" };
    }
    if (!Array.isArray(payload.refill_blocks)) return moved;
    const texts = payload.refill_blocks.flatMap((b: any) => (b?.kind === "text" ? [b.text] : []));
    return message("user", { text: texts.join("\n") });
  }

  if (type === "runtime.session" && payload?.kind === "run") {
    const event = payload.event;
    switch (event?.kind) {
      case "assistant_message_committed":
        return typeof event.text === "string" ? message("assistant", { text: event.text }) : moved;
      case "assistant_tool_calls_committed": {
        if (!Array.isArray(event.tool_calls)) return moved;
        const toolUseBlocks = event.tool_calls.map((c: any) => ({
          id: c.call_id,
          name: c.name,
          input: parseJson(c.args) ?? {},
        }));
        return message("assistant", { metadata: { toolUseBlocks } });
      }
      case "tool_result_batch_committed": {
        const results = Array.isArray(event.results) ? event.results.map(toolResult) : [];
        if (results.length === 0 || results.some((r: any) => !r.ok)) return moved;
        return message("user", {
          isToolResult: true,
          metadata: { toolResults: results.map((r: any) => r.block) },
        });
      }
    }
    return SILENT_RUN_EVENTS.has(event?.kind)
      ? { kind: "ignored", reason: `run event ${event.kind} is not rendered` }
      : { kind: "unknown", reason: `unrecognized run event: ${String(event?.kind)}` };
  }

  return KNOWN_FAMILY.test(String(type))
    ? { kind: "ignored", reason: `${type} is not rendered` }
    : { kind: "unknown", reason: `unrecognized record: ${String(type)}` };
}

export function classifyMuseLine(line: string): NormalizeResult {
  const read = readMuseLine(line);
  if (read.kind === "message") {
    return { kind: "message", line: toClaudeShapedLine(read.message, read.message.uuid) };
  }
  return read.kind === "unknown"
    ? { kind: "unknown", raw: line, reason: read.reason }
    : { kind: "ignored", reason: read.reason };
}

/** Milliseconds since the epoch, from the first 48 bits of a UUIDv7. */
function createdAtOf(uuidV7: string): number {
  return Number.parseInt(uuidV7.replace("-", "").slice(0, 12), 16);
}

/**
 * The log of a Muse session, or null. Muse files it by day:
 * `<data dir>/muse/sessions/YYYY/MM/DD/<id>/session.jsonl`. The id is a UUIDv7,
 * so it names its own day; the neighbours cover time zones. Other providers mint
 * UUIDv7 ids too (Codex), so a miss is ordinary.
 */
export function findMuseLog(sessionId: string): string | null {
  if (!UUID_V7.test(sessionId)) return null;
  const root = join(
    process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"),
    "muse",
    "sessions",
  );
  for (const offset of [0, -DAY_MS, DAY_MS]) {
    const day = new Date(createdAtOf(sessionId) + offset).toISOString().slice(0, 10);
    const file = join(root, ...day.split("-"), sessionId, "session.jsonl");
    if (existsSync(file)) return file;
  }
  return null;
}

/**
 * A Muse conversation read straight from its log: the scanner does not index
 * Muse. A session with no prompt yet is a conversation with no messages.
 */
export async function readMuseConversation(
  sessionId: string,
): Promise<(Conversation & { provider: string }) | null> {
  const filePath = findMuseLog(sessionId);
  if (!filePath) return null;
  const lines = (await readFile(filePath, "utf8")).split("\n").filter(Boolean);
  const messages = lines.flatMap((line) => {
    const read = readMuseLine(line);
    return read.kind === "message" ? [read.message] : [];
  });
  const records = lines.map(parseJson);
  const projectPath: string =
    records.find((r) => r?.payload_type === "runtime.session.metadata")?.payload?.record
      ?.workspace_root ?? "";
  return {
    id: sessionId,
    sessionId,
    filePath,
    projectPath,
    projectName: basename(projectPath),
    sessionName: "",
    account: "",
    messages,
    messageCount: messages.length,
    fullText: messages.map((m) => m.text).join("\n"),
    timestamp: messages.at(-1)?.timestamp ?? new Date(createdAtOf(sessionId)).toISOString(),
    provider: MUSE_PROVIDER,
  };
}
