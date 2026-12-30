import type { StreamerTool } from "./client";

export const listFlowsTools: StreamerTool[] = [
  {
    name: "list_flows",
    description:
      "List the worker's available multi-agent flows and roles, including which roles may ask questions.",
    inputSchema: {},
    handler: async (_args, client) => client.redactedResult(await client.get("/api/flows")),
  },
];
