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
