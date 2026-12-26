/**
 * `handoff_to_threadbase`: a terminal Claude Code session asks the streamer to
 * take it over. The tool only schedules; the streamer kills this terminal and
 * resumes the conversation as a managed session after the current turn ends
 * (`POST /api/sessions/:id/adopt-after-turn`), so the agent must finish its
 * reply rather than wait.
 *
 * On stdio the session identifies itself: this MCP server is a descendant of the
 * `claude` process, which writes `~/.claude/sessions/<pid>.json`. The agent
 * never supplies the id, so it cannot hand off a session other than its own.
 *
 * Over `/mcp` the server is the streamer, which is below no agent of the
 * caller's, so the caller names the session. The REST route still requires
 * `session:control` from the caller's own credential.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { CLAUDE_CODE_PROVIDER } from "../providers";
import {
  type ClaudeRegistryEntry,
  readClaudeSessionRegistry,
} from "../services/sessions/processSessionIds";
import type { SessionResponse } from "../types";
import { type StreamerClient, StreamerHttpError, type StreamerTool, textResult } from "./client";

const execFileAsync = promisify(execFile);

/** Claude may sit behind a shell or npx wrapper; a handful of hops covers it. */
const MAX_HOPS = 8;

export const NOT_CLAUDE =
  "Handoff works only from inside a Claude Code session, and none was found above this MCP server. Nothing was changed.";
export const TOO_OLD =
  "This Threadbase streamer is too old for handoff; update it with `tb-streamer update` and retry. The terminal session keeps running.";
export const SCHEDULED =
  "Handoff scheduled. Tell the user in one line that this terminal session will close once this reply ends and the conversation continues in Threadbase, then end your turn without calling another tool.";

const REMOTE_SCHEDULED =
  "Handoff scheduled. The terminal session closes once its current turn ends (within seconds if it is idle) and the conversation continues in Threadbase. Tell the user so in one line. If that session is your own, end your turn now without calling another tool.";
const NOT_IN_TERMINAL =
  "This session is not running in a terminal on the streamer's machine, so there is nothing to hand over. Nothing was changed.";
const ONLY_CLAUDE = "Only a Claude Code session can be handed over this way. Nothing was changed.";
const ALREADY_MANAGED =
  "This session is already managed by Threadbase; there is nothing to hand off.";

const REFUSALS: Record<string, string> = {
  HANDOFF_ALREADY_MANAGED: ALREADY_MANAGED,
  MISSING_CAPABILITY:
    "This connection is read-only, so it cannot hand a session over; connect with a credential that may control sessions. Nothing was changed.",
  HANDOFF_NO_TURN_STATE:
    "This Claude Code version does not report its turn state, so the streamer cannot tell when the turn ends; update Claude Code and retry. Nothing was changed.",
  HANDOFF_NOT_DISCOVERED:
    "The Threadbase streamer cannot see this session yet; send one more message in its terminal and retry. Nothing was changed.",
  HANDOFF_NO_PID:
    "The Threadbase streamer cannot see this session's process yet; send one more message in its terminal and retry. Nothing was changed.",
  HANDOFF_SESSION_MISMATCH:
    "The streamer could not confirm this session's identity, so it refused the handoff. Nothing was changed.",
  ADOPT_PROJECT_PATH_MISSING:
    "This session's project directory no longer exists, so Threadbase cannot resume it there. Nothing was changed.",
};

export interface FindOwnSessionOptions {
  startPid?: number;
  parentOf?: (pid: number) => Promise<number | null>;
  readEntry?: (pid: number) => Promise<ClaudeRegistryEntry | null>;
  platform?: NodeJS.Platform;
}

async function psParent(pid: number): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync("ps", ["-o", "ppid=", "-p", String(pid)], {
      timeout: 2_000,
    });
    const ppid = Number(stdout.trim());
    return Number.isInteger(ppid) && ppid > 0 ? ppid : null;
  } catch {
    return null;
  }
}

/** The nearest ancestor with a Claude registry entry, or null when there is none. */
export async function findOwnSession(
  opts: FindOwnSessionOptions = {},
): Promise<ClaudeRegistryEntry | null> {
  if ((opts.platform ?? process.platform) === "win32") return null;
  const parentOf = opts.parentOf ?? psParent;
  const readEntry = opts.readEntry ?? readClaudeSessionRegistry;
  let pid: number | null = opts.startPid ?? process.ppid;
  for (let hop = 0; hop < MAX_HOPS && pid != null && pid > 1; hop++) {
    const entry = await readEntry(pid);
    if (entry) return entry;
    pid = await parentOf(pid);
  }
  return null;
}

/** Ask for the takeover; every refusal comes back as a message the agent can relay. */
async function requestHandoff(
  client: StreamerClient,
  sessionId: string,
  body: { pid: number; acceptIdle?: boolean },
): Promise<void> {
  try {
    await client.post(`/api/sessions/${encodeURIComponent(sessionId)}/adopt-after-turn`, body);
  } catch (err) {
    if (!(err instanceof StreamerHttpError)) throw err;
    // A route that does not exist answers 404 with no code; every refusal of ours carries one.
    if (err.status === 404 && !err.code) throw new Error(TOO_OLD);
    const known = err.code ? REFUSALS[err.code] : undefined;
    throw new Error(
      known ?? `${err.message} Nothing was changed; the terminal session keeps running.`,
    );
  }
}

const annotations = { destructiveHint: true, idempotentHint: true, openWorldHint: false };

export function makeHandoffTools(
  find: () => Promise<ClaudeRegistryEntry | null> = findOwnSession,
): StreamerTool[] {
  return [
    {
      name: "handoff_to_threadbase",
      description:
        "Hand this Claude Code session over to Threadbase so it continues on the phone. " +
        "Takes no arguments: the session identifies itself. " +
        "Once the current turn ends, the Threadbase streamer closes this terminal and resumes the same conversation as a session it manages. " +
        "Call it only when the user asks to move this session to Threadbase; after it succeeds, tell the user in one line and end the turn.",
      inputSchema: {},
      annotations,
      handler: async (_args, client) => {
        const own = await find();
        if (!own) throw new Error(NOT_CLAUDE);
        await requestHandoff(client, own.sessionId, { pid: own.pid });
        return textResult({ scheduled: true, sessionId: own.sessionId, instruction: SCHEDULED });
      },
    },
  ];
}

export const handoffTools = makeHandoffTools();

const remoteInput = {
  sessionId: z.string().min(1).describe("Session id, as returned by list_sessions."),
};

/** The same tool for `/mcp`, where the caller names the session. */
export const remoteHandoffTools: StreamerTool[] = [
  {
    name: "handoff_to_threadbase",
    description:
      "Hand a Claude Code session running in a terminal on the streamer's machine over to Threadbase, so it continues on the phone. " +
      "Once that session's current turn ends, or within seconds if it is idle, the Threadbase streamer closes the terminal session and resumes the same conversation as a session it manages. " +
      "Call it only when the user asks to move that session to Threadbase.",
    inputSchema: remoteInput,
    annotations,
    handler: async (args, client) => {
      const { sessionId } = args as z.infer<z.ZodObject<typeof remoteInput>>;
      let s: SessionResponse;
      try {
        await client.get("/api/sessions?limit=1"); // only the list route refreshes discovery
        s = await client.get<SessionResponse>(`/api/sessions/${encodeURIComponent(sessionId)}`);
      } catch (err) {
        if (err instanceof StreamerHttpError && err.status === 404)
          throw new Error("Session not found.");
        throw err;
      }
      if (s.ownership === "managed") throw new Error(ALREADY_MANAGED);
      if (s.ownership !== "external" || s.pid == null) throw new Error(NOT_IN_TERMINAL);
      if ((s.provider ?? CLAUDE_CODE_PROVIDER) !== CLAUDE_CODE_PROVIDER)
        throw new Error(ONLY_CLAUDE);
      // The request comes from outside the turn, so a session already idle is ready now.
      await requestHandoff(client, sessionId, { pid: s.pid, acceptIdle: true });
      return textResult({ scheduled: true, sessionId, instruction: REMOTE_SCHEDULED });
    },
  },
];
