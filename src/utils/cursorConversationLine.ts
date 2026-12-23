/**
 * Cursor CLI agent-transcripts JSONL → Claude-shaped conversation lines.
 *
 * Cursor writes `{ role, message: { content: [{ type, text } | { type:
 * "tool_use", name, input }] } }` (no `type` envelope field, no per-line CLI
 * version), plus `{ type: "turn_ended" }` markers, of which only a failed
 * turn's (it carries the error) renders. Mobile's parser only
 * understands Claude Code JSONL, so chat-bearing lines are rewritten to that
 * shape from the scanner's parse — the same one REST serves them from.
 */

import { parseCursorJsonlLine } from "@threadbase-sh/scanner";
import type { NormalizeResult } from "../services/providers/capabilities";
import { toClaudeShapedLine } from "./claudeShapedLine";

const KNOWN_ROLES = new Set(["user", "assistant", "tool", "system"]);
// Envelope types Cursor writes that carry no chat content.
const KNOWN_MARKER_TYPES = new Set(["turn_ended"]);

type CursorEntry = {
  role?: string;
  type?: string;
  message?: { content?: unknown; role?: string };
};

function parseEntry(line: string): CursorEntry | null {
  try {
    const entry = JSON.parse(line);
    return entry && typeof entry === "object" ? entry : null;
  } catch {
    return null;
  }
}

/** True when a line is Cursor agent-transcripts shaped (not Claude or Codex JSONL). */
export function isCursorTranscriptLine(line: string): boolean {
  const entry = parseEntry(line);
  if (!entry) return false;
  if (typeof entry.type === "string") return KNOWN_MARKER_TYPES.has(entry.type);
  return typeof entry.role === "string" && KNOWN_ROLES.has(entry.role);
}

/**
 * `index` is the line's message index in its file (the offset index's seq),
 * when the caller knows it. It goes into the message uuid, which is how a
 * client matches this live copy against the same message served over REST.
 */
export function classifyCursorLine(line: string, index?: number | null): NormalizeResult {
  const entry = parseEntry(line);
  if (!entry) return { kind: "unknown", raw: line, reason: "line is not valid JSON" };

  if (typeof entry.type === "string" && KNOWN_MARKER_TYPES.has(entry.type)) {
    // A failed turn's marker carries its error, which the scanner renders.
    const message = parseCursorJsonlLine(line, index ?? undefined);
    if (message) return { kind: "message", line: toClaudeShapedLine(message, message.uuid ?? "") };
    return { kind: "ignored", reason: `${entry.type} carries no chat content` };
  }

  const role = entry.role ?? entry.message?.role;
  if (typeof role !== "string" || !KNOWN_ROLES.has(role)) {
    return {
      kind: "unknown",
      raw: line,
      reason: `unrecognized cursor transcript role: ${String(role)}`,
    };
  }

  if (role !== "user" && role !== "assistant") {
    return { kind: "ignored", reason: `role ${role} is not rendered` };
  }

  const message = parseCursorJsonlLine(line, index ?? undefined);
  if (!message) {
    return { kind: "ignored", reason: "message has no text or tool calls" };
  }

  // The scanner derives the uuid (Cursor lines carry none) from the line and
  // its index — the same call REST's parse makes, so the ids match.
  return { kind: "message", line: toClaudeShapedLine(message, message.uuid ?? "") };
}
