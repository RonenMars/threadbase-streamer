import { z } from "zod";
import type { StreamerTool } from "./client";
import { type RunRequest, requestSummary } from "./start-run";

const id = z
  .string()
  .regex(/^[A-Za-z0-9_-]+$/)
  .optional();
const inputSchema = { requestId: id, sessionId: id };

export const getRunTools: StreamerTool[] = [
  {
    name: "get_run",
    description:
      "Provide exactly one of requestId or sessionId. Returns the request status and, once started, the session's latest run identified by turnId. A stale run contains the last stored result.",
    inputSchema,
    handler: async (args, client) => {
      const { requestId, sessionId } = args as z.infer<z.ZodObject<typeof inputSchema>>;
      if ((requestId === undefined) === (sessionId === undefined)) {
        throw new Error("Provide exactly one of requestId or sessionId.");
      }
      const summary = requestId
        ? requestSummary(await client.get<RunRequest>(`/api/run-requests/${requestId}`))
        : { sessionId };
      if (!summary.sessionId) return client.redactedResult(summary);
      const { run } = await client.get<{ run: unknown }>(
        `/api/sessions/${encodeURIComponent(summary.sessionId)}/run`,
      );
      return client.redactedResult({ ...summary, run });
    },
  },
];
