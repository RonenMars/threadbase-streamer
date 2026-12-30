/**
 * The MCP server (#1176), on two transports: stdio for
 * `tb-streamer mcp`, and HTTP at `/mcp` inside the streamer
 * (`api/routes/mcp.routes.ts`, `remoteMcp` flag). Both load it lazily so
 * `serve` never pays for the SDK.
 *
 * Adding a tool (#1178-#1180): one file exporting a `StreamerTool[]`, one import
 * here, one entry in `TOOLS`; both transports then serve it. No `console.log`
 * anywhere this module imports: on stdio, stdout is the protocol.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { getVersion } from "../version";
import { StreamerClient, type StreamerClientOptions, type StreamerTool } from "./client";
import { getRunTools } from "./get-run";
import { handoffTools, remoteHandoffTools } from "./handoff";
import { listFlowsTools } from "./list-flows";
import { listProjectsTools } from "./list-projects";
import { listSessionsTools } from "./list-sessions";
import { readConversationTools } from "./read-conversation";
import { searchConversationsTools } from "./search-conversations";
import { startRunTools } from "./start-run";
import { streamerInfoTools } from "./streamer-info";
import { tailTerminalTools } from "./tail-terminal";
import { waitForTurnTools } from "./wait-for-turn";

const TOOLS: StreamerTool[] = [
  ...streamerInfoTools,
  ...readConversationTools,
  ...listSessionsTools,
  ...tailTerminalTools,
  ...searchConversationsTools,
  ...listProjectsTools,
  ...waitForTurnTools,
];

export function createMcpServer(opts: StreamerClientOptions): McpServer {
  const client = new StreamerClient(opts);
  const server = new McpServer({ name: "threadbase", version: getVersion() });
  const runTools = client.loopback ? [...listFlowsTools, ...startRunTools, ...getRunTools] : [];
  // The handoff differs by transport: only on stdio can the caller be found by walking up from here.
  for (const tool of [
    ...TOOLS,
    ...runTools,
    ...(opts.ownListener ? remoteHandoffTools : handoffTools),
  ]) {
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: tool.annotations ?? { readOnlyHint: true },
      },
      // A thrown Error becomes an `isError` result with its message as the text.
      (args, extra) => tool.handler(args, client, extra.signal),
    );
  }
  // The prompt says "this session", which only stdio can resolve.
  if (opts.ownListener) return server;
  // Claude Code lists an MCP prompt as `/mcp__threadbase__handoff_to_threadbase`.
  server.registerPrompt(
    "handoff_to_threadbase",
    { description: "Move this Claude Code session to Threadbase, to continue it on the phone." },
    () => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: "Call the `handoff_to_threadbase` tool now. If it succeeds, tell me in one line that this terminal will close and the session continues in Threadbase, then end your turn. If it fails, tell me its message.",
          },
        },
      ],
    }),
  );
  return server;
}

// `--port` wins, then THREADBASE_PORT (empty counts as unset), then 8766.
export function resolvePort(flag: string | undefined, env: string | undefined): number {
  const raw = flag ?? (env || "8766");
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port "${raw}": expected an integer between 1 and 65535.`);
  }
  return port;
}

export interface RunMcpOptions {
  host: string;
  port: number;
  apiKey: string | undefined;
}

/** Resolves once the transport is up; the process ends when the client closes stdin. */
export async function runMcp(opts: RunMcpOptions): Promise<void> {
  const server = createMcpServer({
    baseUrl: `http://${opts.host}:${opts.port}`,
    apiKey: opts.apiKey,
    fetchFn: fetch,
  });
  await server.connect(new StdioServerTransport());
}
