import { z } from "zod";

/**
 * Upper bound on directories a session may be given beyond its working
 * directory. Code, not config: each one becomes an `--add-dir` argument and a
 * path the agent may write to.
 */
export const MAX_ADDITIONAL_PATHS = 8;

/** `additionalPaths` on POST /api/sessions/start and /api/sessions/resume. */
export const AdditionalPathsSchema = z.array(z.string().trim().min(1)).max(MAX_ADDITIONAL_PATHS);

/**
 * POST /api/sessions/start for a multi-agent session: a body that names a
 * `flow` or carries a `definition` (exactly one). A body with neither is a
 * terminal session and never reaches this schema (`isAgentStartBody`).
 * The definition is checked against the worker's catalogue separately.
 */
export const AgentStartBodySchema = z
  .object({
    conversationId: z.string().min(1).optional(),
    /** Relative to the browse root; empty is the root itself, as the Browse screen sends. */
    path: z.string().optional(),
    flow: z.string().min(1).max(64).optional(),
    // The flow validator must see every JSON key, including ones z.record drops.
    definition: z
      .custom<object>(
        (value) => typeof value === "object" && value !== null && !Array.isArray(value),
      )
      .optional(),
    /** The first message, sent with the start as the session's first run. */
    message: z.string().min(1).optional(),
    idempotencyKey: z.string().min(1).max(200).optional(),
    // Sent by the mobile app on every start; a multi-agent session has no use for them.
    projectName: z.unknown().optional(),
    provider: z.unknown().optional(),
    additionalPaths: z.unknown().optional(),
  })
  .strict()
  .refine((b) => (b.flow === undefined) !== (b.definition === undefined), {
    message: "Send exactly one of flow and definition",
  });

export type AgentStartBody = z.infer<typeof AgentStartBodySchema>;

/** A start body that asks for a multi-agent session rather than a terminal one. */
export function isAgentStartBody(body: unknown): boolean {
  return typeof body === "object" && body !== null && ("flow" in body || "definition" in body);
}
