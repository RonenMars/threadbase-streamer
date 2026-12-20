import {
  createJsonlParseState,
  parseCodexJsonlLine,
  parseCopilotJsonlLine,
  parseCursorJsonlLine,
  parseGrokJsonlLine,
  parseJsonlLine,
} from "@threadbase-sh/scanner";
import { closeSync, openSync, readSync } from "fs";
import { StringDecoder } from "string_decoder";
import { z } from "zod";
import { isGrokHistoryPath } from "../../grok-transcript-watch";
import {
  CLAUDE_CODE_PROVIDER,
  CODEX_CLI_PROVIDER,
  COPILOT_PROVIDER,
  CURSOR_PROVIDER,
  GROK_BUILD_PROVIDER,
  type ProviderName,
} from "../../providers";
import { isCodexInjectedContext } from "../../utils/codexConversationLine";

const GROK_ACP_METHODS = new Set(["session/update", "_x.ai/session/update"]);
const GROK_ACP_CHAT = new Set(["user_message_chunk", "agent_message_chunk"]);

function grokAcpHasChatChunk(value: object): boolean {
  const entry = value as { method?: unknown; params?: { update?: { sessionUpdate?: unknown } } };
  if (typeof entry.method !== "string" || !GROK_ACP_METHODS.has(entry.method)) return false;
  const kind = entry.params?.update?.sessionUpdate;
  return typeof kind === "string" && GROK_ACP_CHAT.has(kind);
}

const identityRecord = z.object({
  type: z.string().optional(),
  role: z.string().optional(),
  isSidechain: z.boolean().optional(),
  agentId: z.string().optional(),
  sessionId: z.string().optional(),
  payload: z
    .object({
      id: z.string().optional(),
      source: z.unknown().optional(),
    })
    .passthrough()
    .optional(),
});
const spawnSource = z.object({
  subagent: z.object({
    thread_spawn: z.object({ parent_thread_id: z.string().min(1) }),
  }),
});

export function isSubagentPath(filePath: string): boolean {
  return /[/\\]subagents[/\\][^/\\]+\.jsonl$/.test(filePath);
}

export class ConversationClassifier {
  readonly state = createJsonlParseState();
  hasMessages = false;
  isSubagent = false;
  parentConversationId: string | null = null;
  id: string;
  provider: ProviderName;
  private explicitClaudeIdentity = false;
  private sawIdentity = false;
  private readonly fileStem: string;

  /**
   * Nothing later in the file can change the answer: `hasMessages` only ever
   * goes false→true, and identity settles at Codex's line-0 `session_meta` or
   * the first Claude line carrying `isSidechain`. A file with no renderable
   * message is never settled and is read in full — that is how `hasMessages`
   * earns a definitive 0, and such files are small.
   */
  get settled(): boolean {
    return this.hasMessages && this.sawIdentity;
  }

  constructor(filePath: string, provider: ProviderName = CLAUDE_CODE_PROVIDER) {
    this.id =
      filePath
        .split(/[/\\]/)
        .pop()
        ?.replace(/\.jsonl$/, "") ?? filePath;
    this.fileStem = this.id;
    this.provider = provider;
    // Grok 2.x uses the Cursor envelope under agent-host/…/agent-transcripts.
    // Classify it before the Cursor path rule or a cache miss stores Cursor.
    if (isGrokHistoryPath(filePath)) {
      this.provider = GROK_BUILD_PROVIDER;
      this.sawIdentity = true;
    } else if (
      this.provider === CLAUDE_CODE_PROVIDER &&
      /[/\\]agent-transcripts[/\\]/.test(filePath)
    ) {
      this.provider = CURSOR_PROVIDER;
    }
    // Copilot's `<root>/<sessionId>/events.jsonl` names no provider on its lines
    // until a message arrives, so a cache miss is recognised by path, like Cursor.
    if (
      this.provider === CLAUDE_CODE_PROVIDER &&
      /[/\\]session-state[/\\][^/\\]+[/\\]events\.jsonl$/.test(filePath)
    ) {
      this.provider = COPILOT_PROVIDER;
    }
    // Its identity is the directory, never a line, so the first message settles it.
    if (this.provider === COPILOT_PROVIDER) this.sawIdentity = true;
    this.isSubagent = isSubagentPath(filePath);
    if (this.isSubagent) {
      const parts = filePath.split(/[/\\]/);
      const subIdx = parts.lastIndexOf("subagents");
      if (subIdx > 0) this.parentConversationId = parts[subIdx - 1] ?? null;
    }
  }

  append(raw: string) {
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
    if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
    const parsed = identityRecord.safeParse(value);
    if (parsed.success) {
      const entry = parsed.data;
      if (entry.type === "session_meta" && entry.payload) {
        // Copies under agent-transcripts stay cursor; native Codex rollouts
        // still flip here. Overwriting would store imported Cursor history as
        // provider=codex-cli and drop isImportedFromCodex on the list row.
        if (this.provider !== CURSOR_PROVIDER && this.provider !== GROK_BUILD_PROVIDER) {
          this.provider = "codex-cli";
        }
        this.sawIdentity = true;
        if (entry.payload.id) this.id = entry.payload.id;
        // A `subagent` key is what makes it provider-created; the value varies
        // ("review", {other:…}, {thread_spawn:…}) and only thread_spawn names a
        // parent. Keying on the full thread_spawn shape classified the other
        // values as ordinary top-level history and showed them to the user.
        // A string source ("cli", "vscode", "exec", …) is never a subagent.
        // Cursor path-based subagent identity wins over Codex source on imports.
        if (this.provider !== CURSOR_PROVIDER && this.provider !== GROK_BUILD_PROVIDER) {
          const source = entry.payload.source;
          this.isSubagent = typeof source === "object" && source !== null && "subagent" in source;
          const spawn = spawnSource.safeParse(source);
          this.parentConversationId = spawn.success
            ? spawn.data.subagent.thread_spawn.parent_thread_id
            : null;
        }
      } else if (
        (this.provider === CURSOR_PROVIDER && entry.role) ||
        (this.provider === CLAUDE_CODE_PROVIDER &&
          !entry.type &&
          (entry.role === "user" || entry.role === "assistant"))
      ) {
        // Cursor agent-transcripts are `{ role, message }` with no envelope
        // `type`. Claude lines always carry `type: user|assistant`. Sniffing
        // here means a cache miss still classifies the file instead of running
        // it through parseJsonlLine and concluding it has no messages.
        this.provider = CURSOR_PROVIDER;
        this.sawIdentity = true;
      } else if (this.provider === CLAUDE_CODE_PROVIDER && entry.isSidechain !== undefined) {
        this.sawIdentity = true;
        if (entry.isSidechain === true && entry.agentId?.trim()) {
          this.explicitClaudeIdentity = true;
          this.id = this.fileStem;
          this.isSubagent = true;
          this.parentConversationId = entry.sessionId || null;
        } else if (!this.explicitClaudeIdentity) {
          this.isSubagent = false;
        }
      }
    }
    const message =
      this.provider === CODEX_CLI_PROVIDER
        ? parseCodexJsonlLine(raw)
        : this.provider === CURSOR_PROVIDER
          ? parseCursorJsonlLine(raw)
          : this.provider === COPILOT_PROVIDER
            ? parseCopilotJsonlLine(raw)
            : this.provider === GROK_BUILD_PROVIDER
              ? parseGrokJsonlLine(raw)
              : parseJsonlLine(raw, this.state);
    if (message?.role === "user" && isCodexInjectedContext(message.text ?? "")) return null;
    if (message) this.hasMessages = true;
    else if (this.provider === GROK_BUILD_PROVIDER && grokAcpHasChatChunk(value)) {
      this.hasMessages = true;
    }
    return message;
  }
}

/** Bounded memory, using exactly the adapters used by conversation detail. */
export function classifyConversationFile(filePath: string, provider?: ProviderName) {
  const classifier = new ConversationClassifier(filePath, provider ?? CLAUDE_CODE_PROVIDER);
  const fd = openSync(filePath, "r");
  try {
    const buffer = Buffer.alloc(64 * 1024);
    const decoder = new StringDecoder("utf8");
    let pending = "";
    for (;;) {
      const length = readSync(fd, buffer, 0, buffer.length, null);
      if (length === 0) break;
      pending += decoder.write(buffer.subarray(0, length));
      let end = pending.indexOf("\n");
      while (end >= 0) {
        classifier.append(pending.slice(0, end));
        pending = pending.slice(end + 1);
        end = pending.indexOf("\n");
      }
      // Every scan reads every transcript on the box, so stopping at the first
      // line that settles both facts is the difference between reading a few
      // hundred bytes and reading the whole corpus.
      if (classifier.settled) return classifier;
    }
    pending += decoder.end();
    if (pending.trim()) classifier.append(pending);
    return classifier;
  } finally {
    closeSync(fd);
  }
}
