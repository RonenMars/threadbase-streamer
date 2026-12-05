import type Database from "better-sqlite3";

/**
 * Durable receipts for Connect live input (runtime migration 014).
 *
 * The order is the contract: `pending` is written before keys go to tmux, so a
 * streamer that dies mid-dispatch leaves a row that boot turns into `unknown`
 * rather than a missing row that would let the same operation run again.
 * Nothing in this module, or anywhere else, retries a receipt.
 */

export type ReceiptState = "pending" | "accepted" | "rejected" | "unknown";

/** Long enough to answer a client retrying after a reconnect; short enough to stay small. */
export const RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;

export interface ExternalControlReceipt {
  deviceId: string;
  bindingId: string;
  operationId: string;
  sessionId: string;
  requestHash: string;
  actionType: string;
  state: ReceiptState;
  rejectCode: string | null;
  revision: number | null;
  createdAt: number;
  updatedAt: number;
}

interface ReceiptRow {
  device_id: string;
  binding_id: string;
  operation_id: string;
  session_id: string;
  request_hash: string;
  action_type: string;
  state: ReceiptState;
  reject_code: string | null;
  revision: number | null;
  created_at: number;
  updated_at: number;
}

function toReceipt(r: ReceiptRow): ExternalControlReceipt {
  return {
    deviceId: r.device_id,
    bindingId: r.binding_id,
    operationId: r.operation_id,
    sessionId: r.session_id,
    requestHash: r.request_hash,
    actionType: r.action_type,
    state: r.state,
    rejectCode: r.reject_code,
    revision: r.revision,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export class ExternalControlReceiptsRepository {
  private readonly stmts;

  constructor(db: Database.Database) {
    this.stmts = {
      get: db.prepare(
        `SELECT * FROM external_control_receipts
          WHERE device_id = ? AND binding_id = ? AND operation_id = ? AND expires_at > ?`,
      ),
      // OR IGNORE: a concurrent duplicate loses the insert and reads the winner.
      insert: db.prepare(
        `INSERT OR IGNORE INTO external_control_receipts
           (device_id, binding_id, operation_id, session_id, request_hash, action_type,
            state, reject_code, revision, created_at, updated_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
      ),
      // Only out of pending: a settled receipt never changes again.
      settle: db.prepare(
        `UPDATE external_control_receipts
            SET state = ?, reject_code = ?, revision = ?, updated_at = ?
          WHERE device_id = ? AND binding_id = ? AND operation_id = ? AND state = 'pending'`,
      ),
      orphaned: db.prepare(
        `UPDATE external_control_receipts SET state = 'unknown', updated_at = ?
          WHERE state = 'pending'`,
      ),
      prune: db.prepare("DELETE FROM external_control_receipts WHERE expires_at <= ?"),
    };
  }

  get(
    deviceId: string,
    bindingId: string,
    operationId: string,
    now: number = Date.now(),
  ): ExternalControlReceipt | null {
    const row = this.stmts.get.get(deviceId, bindingId, operationId, now) as ReceiptRow | undefined;
    return row ? toReceipt(row) : null;
  }

  /**
   * Insert a receipt in its first state. Returns false when one already exists
   * for this device, binding and operation id: the caller must read and answer
   * with that one, never dispatch.
   */
  insert(
    input: {
      deviceId: string;
      bindingId: string;
      operationId: string;
      sessionId: string;
      requestHash: string;
      actionType: string;
      state: "pending" | "rejected";
      rejectCode?: string;
    },
    now: number = Date.now(),
  ): boolean {
    return (
      this.stmts.insert.run(
        input.deviceId,
        input.bindingId,
        input.operationId,
        input.sessionId,
        input.requestHash,
        input.actionType,
        input.state,
        input.rejectCode ?? null,
        now,
        now,
        now + RECEIPT_TTL_MS,
      ).changes > 0
    );
  }

  settle(
    key: { deviceId: string; bindingId: string; operationId: string },
    outcome: { state: "accepted" | "rejected" | "unknown"; rejectCode?: string; revision?: number },
    now: number = Date.now(),
  ): boolean {
    return (
      this.stmts.settle.run(
        outcome.state,
        outcome.rejectCode ?? null,
        outcome.revision ?? null,
        now,
        key.deviceId,
        key.bindingId,
        key.operationId,
      ).changes > 0
    );
  }

  /**
   * At boot: a receipt still pending belonged to a process that died between
   * writing it and settling it. Whether its keys reached the pane is unknowable,
   * so it becomes `unknown`, and stays that way for the client to review.
   */
  markOrphanedUnknown(now: number = Date.now()): number {
    return this.stmts.orphaned.run(now).changes;
  }

  prune(now: number = Date.now()): number {
    return this.stmts.prune.run(now).changes;
  }
}
