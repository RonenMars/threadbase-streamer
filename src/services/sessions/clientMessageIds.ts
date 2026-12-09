/**
 * Client message ids: a client sends `clientMessageId` with POST /input, and
 * the streamer attaches it to the transcript line Claude writes for that
 * prompt. The client then drops its optimistic bubble by id instead of by
 * text, which fails whenever the saved text differs from what was sent (e.g.
 * Claude prepends leftover input-box text after an interrupt).
 *
 * The streamer is the only writer to the PTY, so the next typed prompt line in
 * the transcript is the one the oldest pending id belongs to (FIFO).
 */

const MAX_ID_LENGTH = 200;
// ponytail: a write that never produces a transcript line (swallowed Enter)
// leaves its id queued, so the next prompt takes it. The client still has its
// text match as a fallback. The cap only bounds memory (Codex, Cursor and
// Copilot lines are never tagged, so their ids are only ever dropped here).
const MAX_PENDING_PER_SESSION = 8;
const MAX_TAGGED_UUIDS = 2000;

/** Optional; throws on a present-but-malformed value, like readIdempotencyKey. */
export function readClientMessageId(body: Record<string, unknown>): string | undefined {
  const raw = body.clientMessageId;
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_ID_LENGTH) {
    throw new Error(
      `clientMessageId must be a non-empty string of at most ${MAX_ID_LENGTH} characters`,
    );
  }
  return raw;
}

/**
 * A Claude transcript line holding a prompt the user typed. Current Claude
 * marks those `origin.kind: "human"`; peer messages, task notifications and
 * interrupts carry another origin or none. Older builds write no `origin`, so
 * then: a plain-string user message that is not meta, a tool result, a
 * compaction summary or a `<command…>`/`<bash…>` wrapper.
 */
export function isTypedUserPrompt(entry: any): boolean {
  if (entry?.type !== "user" || entry.isSidechain) return false;
  if (entry.isMeta || entry.isCompactSummary || entry.toolUseResult !== undefined) return false;
  if (entry.origin !== undefined && entry.origin !== null) return entry.origin.kind === "human";
  const content = entry.message?.content;
  return typeof content === "string" && !content.startsWith("<");
}

export class ClientMessageIds {
  private pending = new Map<string, string[]>();
  private byUuid = new Map<string, string>();

  enqueue(sessionId: string, id: string): void {
    const queue = this.pending.get(sessionId) ?? [];
    queue.push(id);
    if (queue.length > MAX_PENDING_PER_SESSION) queue.shift();
    this.pending.set(sessionId, queue);
  }

  /**
   * Returns `lines` with `clientMessageId` added to each typed prompt line
   * that claims a pending id; every other line is returned untouched.
   */
  tag(sessionId: string, lines: string[]): string[] {
    const queue = this.pending.get(sessionId);
    if (!queue?.length) return lines;
    return lines.map((line) => {
      if (!queue.length) return line;
      let entry: any;
      try {
        entry = JSON.parse(line);
      } catch {
        return line;
      }
      if (!isTypedUserPrompt(entry)) return line;
      const id = queue.shift() as string;
      if (typeof entry.uuid === "string") {
        this.byUuid.set(entry.uuid, id);
        if (this.byUuid.size > MAX_TAGGED_UUIDS) {
          this.byUuid.delete(this.byUuid.keys().next().value as string);
        }
      }
      return JSON.stringify({ ...entry, clientMessageId: id });
    });
  }

  /** The id a REST read attaches to the message with this transcript uuid. */
  forUuid(uuid: string | null | undefined): string | undefined {
    return uuid ? this.byUuid.get(uuid) : undefined;
  }

  clear(sessionId: string): void {
    this.pending.delete(sessionId);
  }
}
