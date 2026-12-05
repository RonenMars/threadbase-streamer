import { z } from "zod";

/** Display text only: stored in runtime.db, never passed to tmux. */
const NameSchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting them is the point
  .refine((s) => !/[\u0000-\u001f\u007f-\u009f]/.test(s), "control characters");

export const CreateWorkspaceSchema = z.strictObject({
  operationId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  name: NameSchema,
  projectPath: z
    .string()
    .min(1)
    .max(4096)
    .refine((s) => !s.includes("\u0000"), "NUL"),
});

export const ListWorkspacesQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

const OperationId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const Revision = z.number().int().min(0);
const Uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);

/**
 * A launch names an approved profile by id and revision, or an agent by
 * provider. There is deliberately no field that carries a command, argv,
 * executable, environment or cwd: those come from local approval only.
 */
const LaunchSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("approved-profile"),
    profileId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/),
    revision: z.number().int().min(1),
  }),
  z.strictObject({
    kind: z.literal("agent"),
    provider: z.string().min(1).max(32),
    resumeConversationId: Uuid.optional(),
    model: z.string().min(1).max(64).optional(),
    effort: z.string().min(1).max(16).optional(),
  }),
]);

export const LaunchPaneSchema = z.strictObject({
  operationId: OperationId,
  expectedRevision: Revision,
  role: z.enum(["agent", "dev-server", "test", "logs", "terminal"]).optional(),
  label: NameSchema,
  launch: LaunchSchema,
  placement: z
    .strictObject({ kind: z.literal("new-window"), name: NameSchema.optional() })
    .optional(),
});

export const RestartPaneSchema = z.strictObject({
  operationId: OperationId,
  expectedRevision: Revision,
});

export const ConfirmedOperationSchema = z.strictObject({
  operationId: OperationId,
  confirmationToken: z.string().regex(/^wc_[A-Za-z0-9_-]{1,64}$/),
});
