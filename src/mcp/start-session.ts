/**
 * `start_session`: spawn a new managed session and submit its first prompt in
 * the same call. Resume is a different operation and is not offered here.
 *
 * Copilot (and a 202 start) is attachable before the TUI will take composer
 * text, so a second tool would race boot. This one waits until
 * `waiting_input` with no open card, then POSTs `/input`.
 */
import { z } from "zod";
import { PROVIDER_NAMES } from "../providers";
import type { SessionResponse } from "../types";
import { type StreamerClient, StreamerHttpError, type StreamerTool, textResult } from "./client";
import { POLL_MS } from "./wait-for-turn";

// Under the 60 s request timeout many MCP clients apply, matching wait_for_turn.
export const READY_TIMEOUT_S = 55;

const REFUSALS: Record<string, string> = {
  MISSING_CAPABILITY:
    "This connection is read-only, so it cannot start a session; connect with a credential that may control sessions. Nothing was started.",
  BROWSE_ROOT_NOT_SET:
    "File browsing is not configured on this streamer, so a session cannot be started. Nothing was started.",
  PROVIDER_NOT_INSTALLED:
    "That provider's CLI is not installed on this machine. Nothing was started.",
  PROVIDER_EXECUTABLE_INVALID:
    "That provider's executable override is invalid. Nothing was started.",
};

const annotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
};

const inputSchema = {
  path: z.string().min(1).describe("Project directory for the new session."),
  provider: z
    .enum(PROVIDER_NAMES)
    .describe("Provider to spawn (claude-code, codex-cli, cursor, or copilot)."),
  prompt: z
    .string()
    .min(1)
    .describe("First user message, submitted once the session can take input."),
  name: z.string().min(1).optional().describe("Optional display name for the session."),
};

interface StartBody {
  session?: SessionResponse;
  id?: string;
  status?: string;
}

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

function mapError(err: unknown, started?: boolean): never {
  if (!(err instanceof StreamerHttpError)) throw err;
  const known = err.code ? REFUSALS[err.code] : undefined;
  if (known) throw new Error(known);
  const suffix = started
    ? " The session exists; call wait_for_turn with its id."
    : " Nothing was started.";
  throw new Error(`${err.message}${suffix}`);
}

function acceptsKickoff(s: SessionResponse): boolean {
  return s.status === "waiting_input" && !s.hasOpenPrompt;
}

async function getSession(client: StreamerClient, id: string): Promise<SessionResponse> {
  try {
    return await client.get<SessionResponse>(`/api/sessions/${encodeURIComponent(id)}`);
  } catch (err) {
    if (err instanceof StreamerHttpError && err.status === 404) {
      throw new Error("Session not found.");
    }
    throw err;
  }
}

async function waitUntilAcceptsKickoff(
  client: StreamerClient,
  session: SessionResponse,
  signal?: AbortSignal,
): Promise<SessionResponse> {
  const deadline = Date.now() + READY_TIMEOUT_S * 1000;
  let s = session;
  for (;;) {
    if (s.status === "idle") {
      throw new Error(
        `Session ${s.id} exited before it could take the prompt. Nothing further was sent.`,
      );
    }
    if (acceptsKickoff(s)) return s;
    const left = deadline - Date.now();
    if (left <= 0) {
      throw new Error(
        s.hasOpenPrompt
          ? `Session ${s.id} is waiting on the user; the prompt was not sent. Call wait_for_turn.`
          : `Session ${s.id} was not ready for input in time; the prompt was not sent. Call wait_for_turn.`,
      );
    }
    await sleep(Math.min(POLL_MS, left), signal);
    s = await getSession(client, session.id);
  }
}

export const startSessionTools: StreamerTool[] = [
  {
    name: "start_session",
    description:
      "Start a new Threadbase session and submit its first prompt in the same call. " +
      "This always creates a new conversation; it does not resume an existing Claude or Codex id. " +
      "Required: `path` (project directory), `provider` (claude-code, codex-cli, cursor, or copilot), `prompt`. " +
      "Optional: `name`. " +
      "Waits until the session can take composer text (Copilot is attachable before it is ready), then sends `prompt`. " +
      "Returns `{ id, status, projectPath }`. After it returns, call wait_for_turn with `id`.",
    inputSchema,
    annotations,
    handler: async (args, client, signal) => {
      const { path, provider, prompt, name } = args as z.infer<z.ZodObject<typeof inputSchema>>;
      let started: StartBody;
      try {
        started = await client.post<StartBody>("/api/sessions/start", { path, provider });
      } catch (err) {
        mapError(err);
      }
      const id = started.session?.id ?? started.id;
      if (!id) throw new Error("The streamer started no session. Nothing was started.");
      let session = started.session ?? (await getSession(client, id));

      if (name) {
        try {
          await client.patch(`/api/sessions/${encodeURIComponent(id)}/name`, { name });
        } catch (err) {
          mapError(err, true);
        }
      }

      session = await waitUntilAcceptsKickoff(client, session, signal);

      try {
        await client.post(`/api/sessions/${encodeURIComponent(id)}/input`, { input: prompt });
      } catch (err) {
        mapError(err, true);
      }

      session = await getSession(client, id);
      return textResult({
        id: session.id,
        status: session.status,
        projectPath: session.projectPath,
      });
    },
  },
];
