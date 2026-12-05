import { randomBytes } from "crypto";

/**
 * Connect live writer leases: one writer per binding, any number of viewers.
 *
 * In memory on purpose. A lease is a claim by a connected client, and after a
 * streamer restart there is no connection left to hold it; the client
 * reconnects and gets a new one. A lease is not ownership of the agent and
 * cannot stop anyone typing at the desk.
 */

export const LEASE_TTL_MS = 30_000;
export const LEASE_RENEW_AFTER_MS = 10_000;

export interface Lease {
  leaseId: string;
  bindingId: string;
  sessionId: string;
  deviceId: string;
  expiresAt: number;
}

export type LeaseResult =
  | { ok: true; lease: Lease }
  | { ok: false; code: "CONTROL_LEASE_HELD" | "LEASE_NOT_HELD" };

export class LeaseTable {
  private readonly byBinding = new Map<string, Lease>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly ttlMs: number = LEASE_TTL_MS,
  ) {}

  private live(bindingId: string): Lease | null {
    const lease = this.byBinding.get(bindingId);
    if (!lease) return null;
    if (lease.expiresAt <= this.now()) {
      this.byBinding.delete(bindingId);
      return null;
    }
    return lease;
  }

  /**
   * A device that already holds the lease gets a fresh one, and its old lease
   * id stops working: a second connection from the same phone fences the first
   * instead of both typing on one lease.
   */
  acquire(input: { bindingId: string; sessionId: string; deviceId: string }): LeaseResult {
    const current = this.live(input.bindingId);
    if (current && current.deviceId !== input.deviceId) {
      return { ok: false, code: "CONTROL_LEASE_HELD" };
    }
    const lease: Lease = {
      leaseId: `lease_${randomBytes(12).toString("base64url")}`,
      bindingId: input.bindingId,
      sessionId: input.sessionId,
      deviceId: input.deviceId,
      expiresAt: this.now() + this.ttlMs,
    };
    this.byBinding.set(input.bindingId, lease);
    return { ok: true, lease };
  }

  /** The lease, only if this device holds it under this id and it has not lapsed. */
  check(bindingId: string, deviceId: string, leaseId: string): Lease | null {
    const lease = this.live(bindingId);
    return lease && lease.deviceId === deviceId && lease.leaseId === leaseId ? lease : null;
  }

  renew(bindingId: string, deviceId: string, leaseId: string): LeaseResult {
    const lease = this.check(bindingId, deviceId, leaseId);
    if (!lease) {
      return this.live(bindingId)
        ? { ok: false, code: "CONTROL_LEASE_HELD" }
        : { ok: false, code: "LEASE_NOT_HELD" };
    }
    lease.expiresAt = this.now() + this.ttlMs;
    return { ok: true, lease };
  }

  /** Idempotent: releasing a lease that lapsed or moved on is not an error. */
  release(bindingId: string, deviceId: string, leaseId: string): boolean {
    if (!this.check(bindingId, deviceId, leaseId)) return false;
    this.byBinding.delete(bindingId);
    return true;
  }

  /** Any live lease on this session, whatever binding it was taken on. */
  heldFor(sessionId: string): Lease | null {
    for (const lease of this.byBinding.values()) {
      if (lease.sessionId === sessionId && this.live(lease.bindingId)) return lease;
    }
    return null;
  }

  /** A binding that changed (new pid, pane, server, conversation) takes its lease with it. */
  dropStale(sessionId: string, currentBindingId: string | null): void {
    for (const [bindingId, lease] of this.byBinding) {
      if (lease.sessionId === sessionId && bindingId !== currentBindingId) {
        this.byBinding.delete(bindingId);
      }
    }
  }
}
