import { createHash } from "crypto";
import { z } from "zod";
import { hexKeyArgs, isPaneId, isSafeLiteral } from "../../tmux/client";

/**
 * What a Connect live client may send to a desktop agent's pane, and the exact
 * tmux argv each action becomes. Nothing else reaches `send-keys`.
 *
 * - `text` types literal characters through `send-keys -H` hex bytes (the only
 *   argv shape tmux's own parser cannot reinterpret; see hexKeyArgs). It never
 *   includes Enter: a pending approval reads Enter as consent, so submitting is
 *   always its own, separately confirmed action.
 * - `key` presses one key from a fixed list. Its tmux key name is a constant
 *   from the table below, never caller text.
 */

/** Wire name → tmux key name. Adding a key is a security decision, not a convenience. */
export const ALLOWED_KEYS = {
  enter: "Enter",
  escape: "Escape",
  tab: "Tab",
  shift_tab: "BTab",
  up: "Up",
  down: "Down",
  left: "Left",
  right: "Right",
  backspace: "BSpace",
  interrupt: "C-c",
} as const;

export type AllowedKey = keyof typeof ALLOWED_KEYS;

const KEY_NAMES = Object.keys(ALLOWED_KEYS) as [AllowedKey, ...AllowedKey[]];

export const ControlActionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("text"),
    text: z.string().refine(isSafeLiteral, {
      message: "text must be 1 B–4 KiB of UTF-8 with no control characters or newlines",
    }),
  }),
  z.object({ type: z.literal("key"), key: z.enum(KEY_NAMES) }),
]);

export type ControlAction = z.infer<typeof ControlActionSchema>;

const opaqueId = (prefix: string) =>
  z
    .string()
    .min(prefix.length + 1)
    .max(128)
    .regex(/^[A-Za-z0-9_-]+$/)
    .refine((s) => s.startsWith(prefix));

export const ConnectBodySchema = z.object({
  bindingId: opaqueId("ext_"),
});

export const LeaseBodySchema = z.object({
  bindingId: opaqueId("ext_"),
  leaseId: opaqueId("lease_"),
});

export const InputBodySchema = z.object({
  bindingId: opaqueId("ext_"),
  leaseId: opaqueId("lease_"),
  /** Client-generated, unique per intended action. The dedupe key, with device and binding. */
  operationId: z
    .string()
    .min(8)
    .max(128)
    .regex(/^[A-Za-z0-9_-]+$/),
  /** The binding's input revision the client last saw; any accepted write advances it. */
  expectedRevision: z.number().int().min(0),
  /** The revision of the screen the user was looking at when they chose this action. */
  screenRevision: z.string().regex(/^sc_[0-9a-f]{8,64}$/),
  action: ControlActionSchema,
});

export type InputBody = z.infer<typeof InputBodySchema>;

/** tmux argv for one action on one verified pane. */
export function actionArgs(paneId: `%${number}`, action: ControlAction): string[] {
  if (!isPaneId(paneId)) throw new Error("invalid pane id");
  if (action.type === "text") return hexKeyArgs(paneId, action.text);
  return ["send-keys", "-t", paneId, ALLOWED_KEYS[action.key]];
}

/**
 * Hash of everything that decides what the operation does. Same operation id
 * with a different hash is a conflict, never a second dispatch. The text itself
 * is only ever stored as part of this hash.
 */
export function requestHash(body: InputBody): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        body.bindingId,
        body.expectedRevision,
        body.screenRevision,
        body.action.type,
        body.action.type === "text" ? body.action.text : body.action.key,
      ]),
    )
    .digest("hex");
}
