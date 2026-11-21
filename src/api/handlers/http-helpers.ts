import { existsSync } from "fs";
import type { IncomingMessage, ServerResponse } from "http";
import type { ConversationListItem } from "../../conversation-cache";
import { MAX_RECORD_BYTES } from "../../e2ee/record";
import { CLAUDE_CODE_PROVIDER, isProviderResumable } from "../../providers";
import type {
  ServerWarmupState,
  SessionListQuery,
  SessionSortKey,
  SortOrder as SessionSortOrder,
  SessionStatus,
} from "../../types";

// Classify whether a conversation can be resumed from the project directory
// (cwd) the session ran in. Shared by the detail handler and the
// resumable-session shape. A conversation's JSONL parses fine even when its
// cwd is gone, so callers still serve the full history — this only flags that
// resume would fail and why. Returns optional meta fields older clients
// ignore: cwd exists → resumable; gone → not resumable, with a
// worktree-specific reason when the path was a git worktree (now removed).
export function classifyResumability(cwd: string | null | undefined): {
  resumable: boolean;
  unavailable_reason?: "path_missing" | "worktree_removed";
} {
  if (!cwd) return { resumable: true };
  if (existsSync(cwd)) return { resumable: true };
  const ranInWorktree = /\/\.worktrees\//.test(cwd) || /\/\.claude\/worktrees\//.test(cwd);
  return {
    resumable: false,
    unavailable_reason: ranInWorktree ? "worktree_removed" : "path_missing",
  };
}

export function conversationToResumableSession(c: ConversationListItem) {
  const availability = classifyResumability(c.projectPath);
  const provider = c.provider ?? CLAUDE_CODE_PROVIDER;
  return {
    type: "conversation" as const,
    id: c.id,
    conversationId: c.id,
    status: "on_hold" as const,
    // A cached conversation with no process behind it. Distinguishes "nobody is
    // running this" from an external session that IS live (ownership "external").
    // Match the rehydrated branch of managedToResponse: same conceptual state
    // ("resumable, no live process") must produce the same wire shape (#438).
    ownership: "historical" as const,
    lifecycle: "resumable" as const,
    lifecycleSource: "reconcile" as const,
    ptyAttached: false,
    projectId: c.projectId ?? undefined,
    projectPath: c.projectPath ?? "",
    projectName: c.projectName ?? "",
    branch: c.branch ?? undefined,
    lastOutput: "",
    elapsedMs: 0,
    // No PTY behind a cached conversation, so there is no phase — emitted
    // explicitly for the same reason as in managedToResponse/discoveredToResponse:
    // the client merges session frames, so an absent key keeps the previous
    // value and the indicator latches. `GET /api/sessions/:id` serves this
    // shape whenever the id is a conversation rather than a live session.
    subStatus: null,
    promptSuggestion: null,
    // Its external owner, if it had one, is gone: clear any turn it reported.
    externalTurn: null,
    inputNotSubmitted: null,
    hasOpenPrompt: false,
    promptCount: c.messageCount,
    startedAt: c.lastActivity,
    completedAt: null,
    lastActivityAt: c.lastActivity,
    ...(c.title != null && { sessionName: c.title }),
    ...(c.model != null && { model: c.model }),
    ...(c.account != null && { account: c.account }),
    messageCount: c.messageCount,
    ...(c.preview != null && { preview: c.preview }),
    ...(c.firstMessage != null && { firstMessageText: c.firstMessage }),
    ...(c.lastMessage != null && { lastMessageText: c.lastMessage }),
    filePath: c.filePath,
    provider,
    resumable: isProviderResumable(provider, availability.resumable),
    ...(availability.unavailable_reason && {
      unavailable_reason: availability.unavailable_reason,
    }),
  };
}

/**
 * Set on a read answered from cache.db while the startup scan is still running.
 * The same fact goes in the body as `warming` wherever the body is an object,
 * because a relayed (e2ee) response may not carry headers. Absent once the scan
 * has finished; clients treat a labelled answer as possibly stale and refetch on
 * the `cache_ready` WebSocket event.
 */
export const WARMING_HEADER = "X-Threadbase-Warming";

/** Spread into an object response body: `warming` while serving partial, else nothing. */
export function warmingTag(state: ServerWarmupState | null | undefined): {
  warming?: ServerWarmupState;
} {
  return state ? { warming: state } : {};
}

export function json(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data));
}

export async function writeHonoResponse(honoRes: Response, res: ServerResponse): Promise<void> {
  const headers: Record<string, string> = {};
  honoRes.headers.forEach((value, key) => {
    headers[key] = value;
  });
  res.writeHead(honoRes.status, headers);
  if (honoRes.body) {
    const reader = honoRes.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(value);
      }
    } finally {
      reader.releaseLock();
    }
  }
  res.end();
}

export function intParam(url: URL, name: string, defaultValue: number): number {
  const val = url.searchParams.get(name);
  if (!val) return defaultValue;
  const parsed = Number.parseInt(val, 10);
  return Number.isNaN(parsed) ? defaultValue : parsed;
}

/** `intParam` held to `[min, max]`, so a client cannot ask for a negative or unbounded page. */
export function boundedIntParam(
  url: URL,
  name: string,
  defaultValue: number,
  min: number,
  max: number,
): number {
  return Math.min(Math.max(intParam(url, name, defaultValue), min), max);
}

/** `refresh=1` style: 1/true → true, 0/false → false, absent/invalid → undefined. */
export function boolQueryParam(url: URL, name: string): boolean | undefined {
  const val = url.searchParams.get(name);
  if (val == null || val === "") return undefined;
  if (val === "1" || val === "true") return true;
  if (val === "0" || val === "false") return false;
  return undefined;
}

export function includeQueryParam(url: URL): "all" | "conversations" | "subagents" | undefined {
  const val = url.searchParams.get("include");
  if (val === "all" || val === "conversations" || val === "subagents") return val;
  return undefined;
}

const VALID_SORT_KEYS: SessionSortKey[] = ["startedAt", "lastActivityAt", "projectName", "status"];
const VALID_ORDERS: SessionSortOrder[] = ["asc", "desc"];
const VALID_STATUSES: SessionStatus[] = ["running", "waiting_input", "idle"];

const SESSIONS_DEFAULT_LIMIT = 200;
const SESSIONS_MAX_LIMIT = 500;

export type ParsedSessionListQuery = { query: SessionListQuery } | { error: string };

export function parseSessionListQuery(url: URL): ParsedSessionListQuery {
  const limitRaw = url.searchParams.get("limit");
  let limit = SESSIONS_DEFAULT_LIMIT;
  if (limitRaw !== null) {
    const n = Number.parseInt(limitRaw, 10);
    if (!Number.isFinite(n) || n < 1 || n > SESSIONS_MAX_LIMIT) {
      return { error: `limit must be 1..${SESSIONS_MAX_LIMIT}` };
    }
    limit = n;
  }

  const sortByRaw = url.searchParams.get("sortBy") ?? "startedAt";
  if (!VALID_SORT_KEYS.includes(sortByRaw as SessionSortKey)) {
    return { error: `sortBy must be one of ${VALID_SORT_KEYS.join(",")}` };
  }
  const sortBy = sortByRaw as SessionSortKey;

  const orderRaw = url.searchParams.get("order") ?? "desc";
  if (!VALID_ORDERS.includes(orderRaw as SessionSortOrder)) {
    return { error: `order must be asc or desc` };
  }
  const order = orderRaw as SessionSortOrder;

  const statusRaw = url.searchParams.get("status");
  let status: SessionStatus[] | undefined;
  if (statusRaw) {
    const parts = statusRaw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const p of parts) {
      if (!VALID_STATUSES.includes(p as SessionStatus)) {
        return { error: `status entry "${p}" is invalid` };
      }
    }
    status = parts as SessionStatus[];
  }

  const cursor = url.searchParams.get("cursor") ?? undefined;

  return { query: { limit, sortBy, order, status, cursor } };
}

export class BodyTooLargeError extends Error {
  // errorMiddleware honours { statusCode, code }, so a handler that does not
  // catch this itself still answers 413 rather than a bare 500.
  readonly statusCode = 413;
  readonly code = "PAYLOAD_TOO_LARGE";
}

/**
 * Read a request body, refusing one that grows past `maxBytes` as the bytes arrive.
 *
 * The default is the sealed-request ceiling, so a plaintext caller is held to
 * what an encrypted one already is. Without a bound a single POST is buffered
 * whole before any handler sees it, and through the relay or a tunnel that
 * request can come from anyone.
 */
export function readRawBody(
  req: IncomingMessage,
  maxBytes: number = MAX_RECORD_BYTES,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let chunks: Buffer[] = [];
    let size = 0;
    let refused = false;
    req.on("data", (chunk: Buffer) => {
      if (refused) return;
      size += chunk.length;
      if (size > maxBytes) {
        // Stop buffering but keep draining, so memory stays flat while the
        // socket stays healthy enough to carry the refusal back.
        refused = true;
        chunks = [];
        reject(new BodyTooLargeError("Request body is too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!refused) resolve(Buffer.concat(chunks));
    });
    req.on("error", reject);
  });
}

export async function readBody(req: IncomingMessage, maxBytes?: number): Promise<any> {
  const raw = (await readRawBody(req, maxBytes)).toString("utf-8");
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    // statusCode/code is the convention errorMiddleware answers with, so a
    // handler that doesn't catch this still replies 400 instead of a bare 500.
    throw Object.assign(new Error("Invalid JSON body"), {
      statusCode: 400,
      code: "INVALID_BODY",
    });
  }
}
