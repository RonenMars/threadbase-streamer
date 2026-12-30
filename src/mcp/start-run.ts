import { z } from "zod";
import { StreamerHttpError, type StreamerTool } from "./client";

const inputSchema = {
  projectPath: z
    .string()
    .describe("Project folder relative to the browse root, or empty for the root."),
  message: z.string().min(1),
  flow: z.string().min(1).max(64).optional(),
  // Keep every field for the streamer's validator, including keys z.record strips.
  definition: z
    .unknown()
    .refine((value) => value !== null && typeof value === "object" && !Array.isArray(value))
    .meta({ type: "object" })
    .optional()
    .describe("A flow definition with a name and steps using roles from list_flows."),
  idempotencyKey: z
    .string()
    .min(1)
    .max(200)
    .describe("Reuse for retries of this exact request only."),
};

export interface RunRequest {
  requestId: string;
  status: string;
  sessionId?: string;
  expiresAt?: number;
  flow?: { name: string; version: string | null };
  code?: string;
  reason?: string;
}

// A pending REST response also contains the phone's approval text and project path.
export function requestSummary({
  requestId,
  status,
  sessionId,
  expiresAt,
  flow,
  code,
  reason,
}: RunRequest) {
  return { requestId, status, sessionId, expiresAt, flow, code, reason };
}

export const startRunTools: StreamerTool[] = [
  {
    name: "start_run",
    description:
      "Request a multi-agent run with exactly one of flow or definition. Returns a requestId immediately. Only a paired device can approve the start. Check progress with get_run.",
    inputSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    handler: async (args, client) => {
      if ((args.flow === undefined) === (args.definition === undefined)) {
        throw new Error("Provide exactly one of flow or definition.");
      }
      try {
        const request = await client.post<RunRequest>("/api/run-requests", args);
        return client.redactedResult(requestSummary(request));
      } catch (error) {
        if (error instanceof StreamerHttpError && error.code === "MISSING_CAPABILITY") {
          throw new Error("Requesting a run requires session:control on this connection.");
        }
        throw error;
      }
    },
  },
];
