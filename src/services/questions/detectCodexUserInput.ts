import type { ConversationMessage } from "@threadbase-sh/scanner";
import type { AskOption, AskQuestion } from "../../types";
import { toolResultText } from "../../utils/claudeShapedLine";

/** Codex's async clarifying-question tool (codex-cli 0.179+). */
export const CODEX_ASYNC_QUESTION_TOOL = "request_user_input_async";

/**
 * Immediate tool result Codex writes when it accepts the question.
 * The user has not answered yet; treating this as the answer would close the card.
 */
export const CODEX_ASYNC_QUESTION_ACCEPT = '{"accepted":true}';

type CodexQuestion = {
  title?: unknown;
  question?: unknown;
  options?: unknown;
};

function asNonEmpty(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function coerceOptions(raw: unknown): AskOption[] | null {
  if (!Array.isArray(raw)) return null;
  const out: AskOption[] = [];
  for (const option of raw) {
    if (typeof option === "string" && option.trim()) {
      out.push({ label: option.trim(), description: "" });
      continue;
    }
    if (option && typeof option === "object" && typeof (option as AskOption).label === "string") {
      const labelled = option as { label: string; description?: unknown };
      if (!labelled.label.trim()) continue;
      out.push({
        label: labelled.label.trim(),
        description: typeof labelled.description === "string" ? labelled.description : "",
      });
    }
  }
  return out.length > 0 ? out : null;
}

/**
 * Map Codex's `{ title, question?, options: string[] }` into the AskQuestion
 * shape mobile already renders. `question` is the body when present; `title`
 * is the header when it differs, otherwise the body.
 */
export function parseCodexAsyncQuestions(raw: unknown): AskQuestion[] | null {
  const questions = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { questions?: unknown }).questions)
      ? (raw as { questions: unknown[] }).questions
      : null;
  if (!questions) return null;
  const out: AskQuestion[] = [];
  for (const item of questions) {
    if (!item || typeof item !== "object") continue;
    const q = item as CodexQuestion;
    const title = asNonEmpty(q.title);
    const body = asNonEmpty(q.question);
    const text = body || title;
    const options = coerceOptions(q.options);
    if (!text || !options) continue;
    out.push({
      question: text,
      header: title && body && title !== body ? title : "",
      multiSelect: false,
      options,
    });
  }
  return out.length > 0 ? out : null;
}

export function askUserQuestionInput(questions: AskQuestion[]): Record<string, unknown> {
  return {
    questions: questions.map((q) => ({
      question: q.question,
      header: q.header,
      multiSelect: q.multiSelect,
      options: q.options,
    })),
  };
}

/** REST/live tool_use: Codex's raw tool becomes AskUserQuestion when parseable. */
export function clientFacingToolUse(
  name: string,
  input: Record<string, unknown>,
): { name: string; input: Record<string, unknown> } {
  if (name !== CODEX_ASYNC_QUESTION_TOOL) return { name, input };
  const questions = parseCodexAsyncQuestions(input);
  if (!questions) return { name, input };
  return { name: "AskUserQuestion", input: askUserQuestionInput(questions) };
}

/** Cache-tail content blocks, already in client shape. */
export function reshapeCachedCodexContent(content: unknown[]): unknown[] {
  const out: unknown[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") {
      out.push(block);
      continue;
    }
    const b = block as {
      type?: string;
      name?: string;
      input?: Record<string, unknown>;
      content?: unknown;
    };
    if (b.type === "tool_use" && typeof b.name === "string") {
      const faced = clientFacingToolUse(b.name, b.input ?? {});
      out.push({ ...b, name: faced.name, input: faced.input });
      continue;
    }
    if (
      b.type === "tool_result" &&
      (b.content === CODEX_ASYNC_QUESTION_ACCEPT || isCodexAsyncQuestionAccept(b.content))
    ) {
      continue;
    }
    out.push(block);
  }
  return out;
}

/** Raw Codex rollout line → pending question, or null. */
export function detectCodexUserInputQuestion(
  rawLine: string,
): { toolUseId: string; questions: AskQuestion[]; codexAsync: true } | null {
  let entry: {
    type?: string;
    payload?: { type?: string; name?: string; arguments?: unknown; call_id?: unknown };
  };
  try {
    entry = JSON.parse(rawLine) as typeof entry;
  } catch {
    return null;
  }
  const payload = entry.payload;
  if (entry.type !== "response_item" || payload?.type !== "function_call") return null;
  if (payload.name !== CODEX_ASYNC_QUESTION_TOOL) return null;
  if (typeof payload.call_id !== "string" || !payload.call_id) return null;
  let args: unknown = payload.arguments;
  if (typeof args === "string") {
    try {
      args = JSON.parse(args);
    } catch {
      return null;
    }
  }
  const questions = parseCodexAsyncQuestions(args);
  if (!questions) return null;
  return { toolUseId: payload.call_id, questions, codexAsync: true };
}

/**
 * A user chat line that answers (or supersedes) an open async question.
 * Tool outputs are not answers: Codex writes `{"accepted":true}` immediately.
 */
export function isCodexUserChatLine(rawLine: string): boolean {
  let entry: {
    type?: string;
    payload?: { type?: string; role?: string; content?: unknown };
  };
  try {
    entry = JSON.parse(rawLine) as typeof entry;
  } catch {
    return false;
  }
  if (entry.type !== "response_item" || entry.payload?.type !== "message") return false;
  if (entry.payload.role !== "user") return false;
  const content = entry.payload.content;
  if (typeof content === "string") return content.trim().length > 0;
  if (!Array.isArray(content)) return false;
  return content.some((block) => {
    if (typeof block === "string") return block.trim().length > 0;
    if (!block || typeof block !== "object") return false;
    const text = (block as { text?: unknown }).text;
    return typeof text === "string" && text.trim().length > 0;
  });
}

export function isCodexAsyncQuestionAccept(content: unknown): boolean {
  return toolResultText(content) === CODEX_ASYNC_QUESTION_ACCEPT;
}

/**
 * Client-facing reshape of a scanner Codex message.
 * Returns null when the only content was the immediate accept result, so the
 * live overlay can ignore the line. REST keeps the message index and serves
 * empty content instead of dropping the row.
 */
export function reshapeCodexConversationMessage(
  message: ConversationMessage,
): ConversationMessage | null {
  const blocks = message.metadata?.toolUseBlocks;
  const results = message.metadata?.toolResults;
  let toolUseBlocks = blocks;
  let toolResults = results;
  let toolUses = message.metadata?.toolUses;
  let changed = false;

  if (blocks?.some((b) => b.name === CODEX_ASYNC_QUESTION_TOOL)) {
    toolUseBlocks = blocks.map((block) => {
      if (block.name !== CODEX_ASYNC_QUESTION_TOOL) return block;
      const questions = parseCodexAsyncQuestions(block.input);
      if (!questions) return block;
      changed = true;
      return { ...block, name: "AskUserQuestion", input: askUserQuestionInput(questions) };
    });
    toolUses = toolUseBlocks.map((b) => b.name);
  }

  if (results?.some((r) => isCodexAsyncQuestionAccept(r.content))) {
    toolResults = results.filter((r) => !isCodexAsyncQuestionAccept(r.content));
    changed = true;
  }

  if (!changed) return message;

  const next: ConversationMessage = {
    ...message,
    metadata: {
      ...message.metadata,
      ...(toolUseBlocks ? { toolUseBlocks } : {}),
      ...(toolUses ? { toolUses } : {}),
      ...(results ? { toolResults: toolResults ?? [] } : {}),
    },
  };
  const hasContent =
    Boolean(next.text) ||
    (next.metadata?.toolUseBlocks?.length ?? 0) > 0 ||
    (next.metadata?.toolResults?.length ?? 0) > 0 ||
    Boolean(next.isThinking && next.thinkingContent);
  return hasContent ? next : null;
}

/** Text to submit to Codex for a card answer. */
export function codexAsyncAnswerText(
  questions: AskQuestion[],
  answers: Record<string, unknown>,
): string | null {
  const parts: string[] = [];
  for (const question of questions) {
    const raw = answers[question.question];
    if (typeof raw === "string" && raw.trim()) {
      parts.push(raw.trim());
      continue;
    }
    if (Array.isArray(raw) && raw.every((item) => typeof item === "string") && raw.length > 0) {
      parts.push(
        raw
          .map((item) => item.trim())
          .filter(Boolean)
          .join(", "),
      );
      continue;
    }
    if (raw && typeof raw === "object" && typeof (raw as { other?: unknown }).other === "string") {
      const other = (raw as { other: string }).other.trim();
      if (!other) return null;
      parts.push(other);
      continue;
    }
    return null;
  }
  return parts.length > 0 ? parts.join("\n") : null;
}
