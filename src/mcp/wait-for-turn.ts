import { z } from "zod";
import type { SessionResponse } from "../types";
import { StreamerHttpError, type StreamerTool, textResult } from "./client";
import { needsUser, toMcpSession } from "./list-sessions";

export const POLL_MS = 1000;
// An External session's state comes from process discovery, which the streamer reuses for 15 s.
export const EXTERNAL_POLL_MS = 5000;
// Under the 60 s request timeout many MCP clients apply, so the default call returns before it is cut off.
export const DEFAULT_TIMEOUT_S = 55;
const MAX_TIMEOUT_S = 600;

// Needs-you first: a gate open on a settled turn is what the caller must act on.
function outcomeOf(s: SessionResponse): "needs_you" | "waiting_input" | "idle" | "unknown" | null {
  if (needsUser(s)) return "needs_you";
  // An External session's `status` is always `idle`; its turn is in `externalTurn`.
  if (s.ownership === "external") {
    if (s.externalTurn?.state === "busy") return null;
    return s.externalTurn?.state === "idle" ? "idle" : "unknown";
  }
  if (s.status === "running") return null;
  // Anything else has no live process, `on_hold` (a past conversation) included.
  return s.status === "waiting_input" ? "waiting_input" : "idle";
}

// Rejects as soon as the client cancels, so an abandoned wait stops polling the streamer.
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("Cancelled."));
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Cancelled."));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

const inputSchema = {
  sessionId: z.string().min(1).describe("Session id, as returned by list_sessions."),
  timeoutSeconds: z
    .number()
    .int()
    .min(1)
    .max(MAX_TIMEOUT_S)
    .default(DEFAULT_TIMEOUT_S)
    .describe(`How long to wait, 1-${MAX_TIMEOUT_S} (default ${DEFAULT_TIMEOUT_S}).`),
};

export const waitForTurnTools: StreamerTool[] = [
  {
    name: "wait_for_turn",
    description:
      "Wait until a session finishes its turn, goes idle, or needs the user, then return. " +
      "Returns `{ outcome, session }`: `outcome` is `needs_you`, `waiting_input`, `idle`, `unknown` when an External session's turn cannot be seen (waiting will not help), " +
      "or `timeout` when `timeoutSeconds` passed first (call again to keep waiting); " +
      "`session` has the list_sessions shape. Returns at once when the session is already settled. " +
      "If your client cuts tool calls off sooner than the timeout, pass a smaller `timeoutSeconds` and loop. An unknown id is an error.",
    inputSchema,
    handler: async (args, client, signal) => {
      const { sessionId, timeoutSeconds } = args as z.infer<z.ZodObject<typeof inputSchema>>;
      const path = `/api/sessions/${encodeURIComponent(sessionId)}`;
      const deadline = Date.now() + timeoutSeconds * 1000;
      for (;;) {
        let s: SessionResponse;
        try {
          s = await client.get<SessionResponse>(path);
          if (s.ownership !== "managed") {
            // Only the list route refreshes discovery. Without this the answer is
            // as old as the last time some client listed the sessions.
            await client.get("/api/sessions?limit=1");
            s = await client.get<SessionResponse>(path);
          }
        } catch (err) {
          if (err instanceof StreamerHttpError && err.status === 404) {
            throw new Error("Session not found.");
          }
          throw err;
        }
        const outcome = outcomeOf(s);
        if (outcome) return textResult({ outcome, session: toMcpSession(s) });
        const left = deadline - Date.now();
        if (left <= 0) return textResult({ outcome: "timeout", session: toMcpSession(s) });
        const pollMs = s.ownership === "external" ? EXTERNAL_POLL_MS : POLL_MS;
        await sleep(Math.min(pollMs, left), signal);
      }
    },
  },
];
