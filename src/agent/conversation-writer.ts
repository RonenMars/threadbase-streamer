// src/agent/conversation-writer.ts
//
// A multi-agent session's transcript: one JSONL per session, holding each
// user prompt and each final answer. GET /api/conversations/:id reads it
// directly; ConversationCache and its watcher do not index these files.

import { renameSync } from "node:fs";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export interface AppendArgs {
  sessionId: string;
  turnId: string;
  content: string;
  reviewerOverruled?: boolean;
}

export interface AgentTurn {
  role: "user" | "assistant";
  turnId: string;
  content: string;
  /** Epoch milliseconds. */
  timestamp: number;
  /** Set on an assistant record that holds a failure reason, not an answer. */
  failed?: true;
}

export interface ConversationWriter {
  appendAssistantTurn(args: AppendArgs): Promise<void>;
  /** A turn that ended in `terminal_failure`: its reason, as a flagged answer. */
  appendFailedTurn(args: { sessionId: string; turnId: string; reason: string }): Promise<void>;
  appendUserTurn(args: Omit<AgentTurn, "role"> & { sessionId: string }): Promise<void>;
  /** Oldest first. Empty for an id with no agent transcript. */
  readTurns(sessionId: string): Promise<AgentTurn[]>;
  /** Soft delete: the file is kept under another name and no longer read. */
  softDelete(sessionId: string): void;
}

// A session id is a nanoid. It reaches readTurns from a URL and is joined into
// a path, so nothing else is read.
const SESSION_ID = /^[A-Za-z0-9_-]+$/;

function parseTurn(line: string): AgentTurn | null {
  try {
    const turn = JSON.parse(line) as AgentTurn | null;
    return (turn?.role === "user" || turn?.role === "assistant") &&
      typeof turn.content === "string" &&
      typeof turn.timestamp === "number"
      ? turn
      : null;
  } catch {
    return null; // a line still being written
  }
}

export function createConversationWriter(opts: { baseDir: string }): ConversationWriter {
  const { baseDir } = opts;
  const fileFor = (sessionId: string): string => join(baseDir, `${sessionId}.jsonl`);
  const append = async (sessionId: string, record: object): Promise<void> => {
    const file = fileFor(sessionId);
    await mkdir(dirname(file), { recursive: true });
    await appendFile(file, `${JSON.stringify(record)}\n`, { encoding: "utf8" });
  };

  return {
    async appendAssistantTurn(args: AppendArgs): Promise<void> {
      if (!args.content || args.content.length === 0) {
        throw new Error("ConversationWriter: refusing to write empty assistant turn");
      }
      await append(args.sessionId, {
        role: "assistant" as const,
        turnId: args.turnId,
        content: args.content,
        timestamp: Date.now(),
        ...(args.reviewerOverruled ? { reviewerOverruled: true } : {}),
      });
    },
    async appendFailedTurn({ sessionId, turnId, reason }): Promise<void> {
      await append(sessionId, {
        role: "assistant",
        turnId,
        content: reason,
        timestamp: Date.now(),
        failed: true,
      });
    },
    async appendUserTurn({ sessionId, turnId, content, timestamp }): Promise<void> {
      await append(sessionId, { role: "user", turnId, content, timestamp });
    },
    async readTurns(sessionId: string): Promise<AgentTurn[]> {
      if (!SESSION_ID.test(sessionId)) return [];
      let text: string;
      try {
        text = await readFile(fileFor(sessionId), "utf8");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw err;
      }
      // Sorted because a fast answer can be appended before its prompt.
      return text
        .split("\n")
        .map(parseTurn)
        .filter((turn): turn is AgentTurn => turn !== null)
        .sort((a, b) => a.timestamp - b.timestamp);
    },
    softDelete(sessionId: string): void {
      if (!SESSION_ID.test(sessionId)) return;
      try {
        renameSync(fileFor(sessionId), `${fileFor(sessionId)}.deleted`);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
    },
  };
}
