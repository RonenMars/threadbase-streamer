import { createHash, randomBytes } from "crypto";

/**
 * Short-lived confirmation tokens for destructive workspace operations
 * (spec §8.1, §8.4): a close or stop is only carried out against the exact
 * impact the user was shown.
 *
 * A token is bound to the device that asked for the preview, the workspace,
 * the operation kind, its target, the workspace revision and a hash of the
 * impact (which panes, which runs, which processes). It is single-use and
 * held in memory only: a streamer restart drops every outstanding token, so a
 * stale preview fails closed and the client previews again.
 */

export const CONFIRMATION_TTL_MS = 60_000;
const MAX_OUTSTANDING = 256;

export type ConfirmationKind = "close" | "stop";

export interface ConfirmationBinding {
  principalId: string;
  workspaceId: string;
  kind: ConfirmationKind;
  /** Logical pane id for a close; the workspace id for a stop. */
  target: string;
  revision: number;
  impactHash: string;
}

export type ConfirmationFailure = "CONFIRMATION_REQUIRED" | "CONFIRMATION_EXPIRED";

export function impactHash(parts: unknown): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export class ConfirmationTokens {
  private tokens = new Map<string, ConfirmationBinding & { expiresAt: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  issue(binding: ConfirmationBinding): { token: string; expiresAt: number } {
    this.sweep();
    if (this.tokens.size >= MAX_OUTSTANDING) {
      // Oldest first: Map iterates in insertion order.
      const first = this.tokens.keys().next().value;
      if (first !== undefined) this.tokens.delete(first);
    }
    const token = `wc_${randomBytes(18).toString("base64url")}`;
    const expiresAt = this.now() + CONFIRMATION_TTL_MS;
    this.tokens.set(token, { ...binding, expiresAt });
    return { token, expiresAt };
  }

  /**
   * Spend `token` if it was issued for exactly this binding. It is consumed
   * whether or not it matches, so a token cannot be probed against several
   * targets.
   */
  consume(
    token: string,
    expected: ConfirmationBinding,
  ): { ok: true } | { ok: false; code: ConfirmationFailure } {
    const held = this.tokens.get(token);
    this.tokens.delete(token);
    if (!held) return { ok: false, code: "CONFIRMATION_REQUIRED" };
    if (held.expiresAt <= this.now()) return { ok: false, code: "CONFIRMATION_EXPIRED" };
    const same =
      held.principalId === expected.principalId &&
      held.workspaceId === expected.workspaceId &&
      held.kind === expected.kind &&
      held.target === expected.target &&
      held.revision === expected.revision &&
      held.impactHash === expected.impactHash;
    return same ? { ok: true } : { ok: false, code: "CONFIRMATION_REQUIRED" };
  }

  /** Revoking a device invalidates everything it was shown. */
  revokePrincipal(principalId: string): void {
    for (const [t, b] of this.tokens) if (b.principalId === principalId) this.tokens.delete(t);
  }

  private sweep(): void {
    const now = this.now();
    for (const [t, b] of this.tokens) if (b.expiresAt <= now) this.tokens.delete(t);
  }
}
