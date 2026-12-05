import { getLogger } from "../../logger";
import { CLAUDE_CODE_PROVIDER, CODEX_CLI_PROVIDER } from "../../providers";
import type { SessionStore } from "../../session-store";
import {
  createTmuxExec,
  parseTmuxVersion,
  readTmuxVersion,
  TmuxError,
  type TmuxExec,
  tmuxVersionSupported,
} from "../../tmux/client";
import { listPanes } from "../../tmux/pane-inventory";
import { processStartToken, readProcessTable, verifyForeground } from "../../tmux/process-table";
import { capturePane, type PaneScreen } from "../../tmux/screen";
import { bootIdentity } from "../../tmux/server-registry";
import type { DiscoveredProcess, LiveControlProjection } from "../../types";
import type { Principal } from "../security/capabilities";
import { codexRolloutIdForPid, readClaudeSessionRegistry } from "../sessions/processSessionIds";
import type { ExternalControlConfig } from "./config";
import {
  ALLOWED_KEYS,
  type AllowedKey,
  actionArgs,
  type InputBody,
  requestHash,
} from "./input-policy";
import { LEASE_RENEW_AFTER_MS, LEASE_TTL_MS, type Lease, LeaseTable } from "./leases";
import type { ExternalControlReceipt, ExternalControlReceiptsRepository } from "./receipts";
import type { ExternalControlGrantsRepository, ExternalControlScope } from "./repository";
import {
  type ExternalBinding,
  LIVE_CONTROL_PROVIDERS,
  type ResolverDeps,
  resolveBinding,
  type UnavailableReason,
} from "./resolver";

const log = getLogger("external-control");

export type StatusReason =
  | UnavailableReason
  | "NOT_CONFIGURED"
  | "TMUX_VERSION_UNSUPPORTED"
  | "NOT_EXTERNAL"
  | "CONTROL_NOT_GRANTED"
  | "DEVICE_CREDENTIAL_REQUIRED"
  | "GRANTS_UNAVAILABLE";

export interface LiveControlCapabilities {
  screen: boolean;
  /** Typed text and the allowed keys, under a writer lease. */
  input: boolean;
}

export interface LiveControlStatus {
  available: boolean;
  reason?: StatusReason;
  runtime: "tmux";
  capabilities: LiveControlCapabilities;
  /** Only for a device holding a grant on this exact binding. */
  bindingId?: string;
  /** The binding's input revision: advances on every accepted write. */
  bindingRevision?: number;
  grantExpiresAt?: string;
  /** Copy mode etc.: the screen is readable but would not take input. */
  paneInMode?: boolean;
  /** The keys `input` accepts; present only when input is. */
  keys?: AllowedKey[];
  /** Who holds the writer lease; present only when input is. */
  lease?: { state: "none" | "held_by_you" | "held_by_other"; expiresAt?: string };
}

/** Session responses carry this; see the type's own note in src/types.ts. */
export type { LiveControlProjection };

export type Failure = {
  ok: false;
  status: 400 | 403 | 409 | 429 | 503;
  code: string;
  reason?: string;
  extra?: Record<string, unknown>;
};

export type ScreenResult = { ok: true; bindingId: string; screen: PaneScreen } | Failure;

export type ConnectResult =
  | {
      ok: true;
      bindingId: string;
      leaseId: string;
      expiresAt: string;
      ttlMs: number;
      renewAfterMs: number;
      revision: number;
    }
  | Failure;

export type InputResult =
  | {
      ok: true;
      status: "accepted";
      operationId: string;
      revision: number;
      replayed?: true;
    }
  | Failure;

/** A projection read starts at most one tmux probe per session per interval. */
const PROJECTION_TTL_MS = 15_000;
const RECEIPT_PRUNE_EVERY = 200;
export interface ExternalControlServiceDeps {
  config: () => ExternalControlConfig | null;
  sessionStore: Pick<SessionStore, "externalFor" | "externalProcesses">;
  grants: () => ExternalControlGrantsRepository | null;
  /** Durable input receipts; input fails closed without them. */
  receipts?: () => ExternalControlReceiptsRepository | null;
  /** Per-device input budget; true when the call may proceed. */
  rateLimit?: (deviceId: string) => boolean;
  /** Injectable for tests; defaults build the real tmux/ps/registry readers. */
  resolverDeps?: (config: ExternalControlConfig) => ResolverDeps;
  versionCheck?: (tmuxPath: string) => Promise<boolean>;
  now?: () => number;
}

function fail(
  status: Failure["status"],
  code: string,
  reason?: string,
  extra?: Record<string, unknown>,
): Failure {
  return { ok: false, status, code, ...(reason && { reason }), ...(extra && { extra }) };
}

/** A failed bind, as the HTTP answer a write route gives. */
function bindFailure(reason: StatusReason): Failure {
  if (
    reason === "NOT_CONFIGURED" ||
    reason === "TMUX_VERSION_UNSUPPORTED" ||
    reason === "TMUX_UNAVAILABLE"
  ) {
    return fail(503, "TMUX_UNAVAILABLE", reason);
  }
  return fail(409, "EXTERNAL_BINDING_STALE", reason);
}

function unavailable(reason: StatusReason): LiveControlStatus {
  return {
    available: false,
    reason,
    runtime: "tmux",
    capabilities: { screen: false, input: false },
  };
}

export function currentConversationFor(proc: DiscoveredProcess): Promise<string | null> {
  if (proc.provider === CLAUDE_CODE_PROVIDER) {
    return readClaudeSessionRegistry(proc.pid, { processStartedAt: proc.startedAt }).then(
      (e) => e?.sessionId ?? null,
    );
  }
  if (proc.provider === CODEX_CLI_PROVIDER) return codexRolloutIdForPid(proc.pid);
  return Promise.resolve(null);
}

/** The real tmux, ps and provider-registry readers; shared by the server and the CLI. */
export function buildResolverDeps(
  config: ExternalControlConfig,
  exec: TmuxExec,
  otherAgentPids: () => number[],
): ResolverDeps {
  return {
    exec,
    sockets: config.sockets,
    bootId: bootIdentity,
    processTable: readProcessTable,
    startToken: processStartToken,
    currentConversation: currentConversationFor,
    otherAgentPids,
  };
}

/**
 * "Connect live": is this external session bound to exactly one tmux pane, may
 * this device see it, and — under a writer lease — type into it.
 *
 * It never touches the agent's lifecycle: no spawn, resume, stop or kill, and
 * nothing here makes the session managed. Every write re-proves the binding,
 * the grant, the lease, the input revision and the screen the user saw, then
 * records a durable receipt before a single key is sent. Nothing is retried.
 */
export class ExternalControlService {
  private readonly execs = new Map<string, TmuxExec>();
  private readonly versionOk = new Map<string, Promise<boolean>>();
  readonly leases: LeaseTable;
  /** bindingId → accepted writes. A new binding starts again at 0. */
  private readonly revisions = new Map<string, number>();
  /** bindingId → tail of the write queue: one write at a time per pane. */
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly projections = new Map<
    string,
    { at: number; value: LiveControlProjection; refreshing?: boolean }
  >();
  private inserts = 0;

  constructor(private readonly deps: ExternalControlServiceDeps) {
    this.leases = new LeaseTable(() => this.now());
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private resolverDeps(config: ExternalControlConfig): ResolverDeps {
    if (this.deps.resolverDeps) return this.deps.resolverDeps(config);
    let exec = this.execs.get(config.tmuxPath);
    if (!exec) {
      exec = createTmuxExec(config.tmuxPath);
      this.execs.set(config.tmuxPath, exec);
    }
    return buildResolverDeps(config, exec, () =>
      this.deps.sessionStore.externalProcesses().map((p) => p.pid),
    );
  }

  private versionSupported(tmuxPath: string): Promise<boolean> {
    if (this.deps.versionCheck) return this.deps.versionCheck(tmuxPath);
    let p = this.versionOk.get(tmuxPath);
    if (!p) {
      p = readTmuxVersion(tmuxPath).then(
        (out) => tmuxVersionSupported(parseTmuxVersion(out)),
        () => false,
      );
      this.versionOk.set(tmuxPath, p);
    }
    return p;
  }

  private async bind(
    sessionId: string,
  ): Promise<
    | { ok: true; binding: ExternalBinding; config: ExternalControlConfig }
    | { ok: false; reason: StatusReason; notFound?: boolean }
  > {
    const config = this.deps.config();
    if (!config) return { ok: false, reason: "NOT_CONFIGURED" };
    if (!(await this.versionSupported(config.tmuxPath))) {
      return { ok: false, reason: "TMUX_VERSION_UNSUPPORTED" };
    }
    const proc = this.deps.sessionStore.externalFor(sessionId);
    if (!proc) return { ok: false, reason: "NOT_EXTERNAL" };
    const started = this.now();
    const result = await resolveBinding(proc, sessionId, this.resolverDeps(config)).catch(() => ({
      ok: false as const,
      reason: "TMUX_UNAVAILABLE" as const,
    }));
    log.info("external_control.bind", {
      outcome: result.ok ? "bound" : result.reason,
      provider: proc.provider,
      ...(result.ok && { bindingId: result.binding.bindingId }),
      durationMs: this.now() - started,
    });
    // A lease is on a binding, not a session: a new pid, pane, server or
    // conversation ends it, and the client has to connect again.
    this.leases.dropStale(sessionId, result.ok ? result.binding.bindingId : null);
    this.remember(
      sessionId,
      result.ok ? result.binding : null,
      result.ok ? undefined : result.reason,
    );
    return result.ok ? { ...result, config } : result;
  }

  private revision(bindingId: string): number {
    return this.revisions.get(bindingId) ?? 0;
  }

  private remember(
    sessionId: string,
    binding: ExternalBinding | null,
    reason?: StatusReason,
  ): void {
    const value: LiveControlProjection = binding
      ? {
          available: true,
          runtime: "tmux",
          capabilities: { screen: true, input: !binding.paneInMode },
          bindingRevision: this.revision(binding.bindingId),
        }
      : {
          available: false,
          ...(reason && { reason }),
          runtime: "tmux",
          capabilities: { screen: false, input: false },
        };
    this.projections.set(sessionId, { at: this.now(), value });
  }

  /**
   * The `liveControl` field on a session response. Synchronous, because the
   * session list is: it answers from the last bind and, when that is older
   * than PROJECTION_TTL_MS, starts one background bind for the next read.
   */
  projection(proc: DiscoveredProcess, sessionId: string): LiveControlProjection {
    if (!LIVE_CONTROL_PROVIDERS.has(proc.provider) || proc.teammate) {
      return {
        available: false,
        reason: "PROVIDER_UNSUPPORTED",
        runtime: "tmux",
        capabilities: { screen: false, input: false },
      };
    }
    const cached = this.projections.get(sessionId);
    const fresh = cached && this.now() - cached.at < PROJECTION_TTL_MS;
    if (!fresh && !cached?.refreshing) {
      const entry = cached ?? {
        at: 0,
        value: {
          available: false,
          reason: "CHECKING" as const,
          runtime: "tmux" as const,
          capabilities: { screen: false, input: false },
        },
      };
      entry.refreshing = true;
      this.projections.set(sessionId, entry);
      void this.bind(sessionId)
        .catch(() => undefined)
        .finally(() => {
          const e = this.projections.get(sessionId);
          if (e) e.refreshing = false;
        });
    }
    return { ...(this.projections.get(sessionId)?.value as LiveControlProjection) };
  }

  /** The live writer lease on this session, for lifecycle actions to respect. */
  heldLease(sessionId: string): Lease | null {
    return this.leases.heldFor(sessionId);
  }

  /** Device principals only: the shared API key names no device a grant could be for. */
  private grantFor(
    principal: Principal | undefined,
    binding: ExternalBinding,
    scope: ExternalControlScope = "screen",
  ) {
    if (principal?.kind !== "device" || !principal.deviceId) {
      return { ok: false as const, reason: "DEVICE_CREDENTIAL_REQUIRED" as const };
    }
    const repo = this.deps.grants();
    if (!repo) return { ok: false as const, reason: "GRANTS_UNAVAILABLE" as const };
    const grant = repo.findActive(principal.deviceId, binding.fingerprint, scope, this.now());
    return grant
      ? { ok: true as const, grant, deviceId: principal.deviceId }
      : { ok: false as const, reason: "CONTROL_NOT_GRANTED" as const };
  }

  /** Whether the session exists for this API at all (managed or external). */
  async status(sessionId: string, principal: Principal | undefined): Promise<LiveControlStatus> {
    const bound = await this.bind(sessionId);
    if (!bound.ok) return unavailable(bound.reason);
    const grant = this.grantFor(principal, bound.binding);
    // The pane exists and is eligible, but nothing identifying leaves the
    // server until this device holds a grant on this exact binding.
    if (!grant.ok) return { ...unavailable(grant.reason) };
    const { binding } = bound;
    const canInput = grant.grant.scopes.includes("input") && !binding.paneInMode;
    const lease = this.leases.heldFor(sessionId);
    return {
      available: true,
      runtime: "tmux",
      capabilities: { screen: true, input: canInput },
      bindingId: binding.bindingId,
      bindingRevision: this.revision(binding.bindingId),
      grantExpiresAt: new Date(grant.grant.expiresAt).toISOString(),
      paneInMode: binding.paneInMode,
      ...(canInput && {
        keys: Object.keys(ALLOWED_KEYS) as AllowedKey[],
        lease: !lease
          ? { state: "none" as const }
          : {
              state:
                lease.deviceId === grant.deviceId
                  ? ("held_by_you" as const)
                  : ("held_by_other" as const),
              expiresAt: new Date(lease.expiresAt).toISOString(),
            },
      }),
    };
  }

  async screen(sessionId: string, principal: Principal | undefined): Promise<ScreenResult> {
    const bound = await this.bind(sessionId);
    if (!bound.ok) return bindFailure(bound.reason);
    const grant = this.grantFor(principal, bound.binding);
    if (!grant.ok)
      return { ok: false, status: 403, code: "CONTROL_NOT_GRANTED", reason: grant.reason };

    const { binding, config } = bound;
    const deps = this.resolverDeps(config);
    let screen: PaneScreen;
    try {
      screen = await capturePane(deps.exec, binding.socketPath, binding.pane.paneId);
    } catch {
      return { ok: false, status: 503, code: "TMUX_UNAVAILABLE", reason: "TMUX_UNAVAILABLE" };
    }
    // The agent can exit between bind and capture, leaving its shell on the
    // pane. Recheck after the capture so a shell screen is never served as
    // the agent's.
    if (!(await this.stillBound(binding, deps))) {
      return { ok: false, status: 409, code: "EXTERNAL_BINDING_STALE", reason: "NOT_FOREGROUND" };
    }
    return { ok: true, bindingId: binding.bindingId, screen };
  }

  /**
   * Bind, then require that the client is talking about this exact binding and
   * that the device holds the input scope on it. Shared by connect and renew.
   */
  private async authorizeInput(
    sessionId: string,
    principal: Principal | undefined,
    bindingId: string,
  ): Promise<
    | {
        ok: true;
        binding: ExternalBinding;
        config: ExternalControlConfig;
        deviceId: string;
      }
    | Failure
  > {
    const bound = await this.bind(sessionId);
    if (!bound.ok) return bindFailure(bound.reason);
    if (bound.binding.bindingId !== bindingId) {
      return fail(409, "EXTERNAL_BINDING_STALE", "BINDING_CHANGED", {
        bindingId: bound.binding.bindingId,
      });
    }
    const grant = this.grantFor(principal, bound.binding, "input");
    if (!grant.ok) {
      // A view-only grant is still a grant: say which scope is missing.
      const viewOnly =
        grant.reason === "CONTROL_NOT_GRANTED" && this.grantFor(principal, bound.binding).ok;
      return fail(403, "CONTROL_NOT_GRANTED", viewOnly ? "INPUT_NOT_GRANTED" : grant.reason);
    }
    return { ok: true, binding: bound.binding, config: bound.config, deviceId: grant.deviceId };
  }

  /** Take the writer lease. Never creates a grant, and never touches the agent. */
  async connect(
    sessionId: string,
    principal: Principal | undefined,
    body: { bindingId: string },
  ): Promise<ConnectResult> {
    const auth = await this.authorizeInput(sessionId, principal, body.bindingId);
    if (!auth.ok) return auth;
    const result = this.leases.acquire({
      bindingId: auth.binding.bindingId,
      sessionId,
      deviceId: auth.deviceId,
    });
    log.info("external_control.lease", {
      event: "connect",
      outcome: result.ok ? "acquired" : result.code,
      bindingId: auth.binding.bindingId,
      deviceId: auth.deviceId,
    });
    if (!result.ok) return fail(409, result.code);
    return {
      ok: true,
      bindingId: auth.binding.bindingId,
      leaseId: result.lease.leaseId,
      expiresAt: new Date(result.lease.expiresAt).toISOString(),
      ttlMs: LEASE_TTL_MS,
      renewAfterMs: LEASE_RENEW_AFTER_MS,
      revision: this.revision(auth.binding.bindingId),
    };
  }

  /** Extend the lease, re-proving the binding and grant: a renewal is not a free pass. */
  async renew(
    sessionId: string,
    principal: Principal | undefined,
    body: { bindingId: string; leaseId: string },
  ): Promise<ConnectResult> {
    const auth = await this.authorizeInput(sessionId, principal, body.bindingId);
    if (!auth.ok) {
      if (principal?.kind === "device" && principal.deviceId) {
        this.leases.release(body.bindingId, principal.deviceId, body.leaseId);
      }
      return auth;
    }
    const result = this.leases.renew(auth.binding.bindingId, auth.deviceId, body.leaseId);
    if (!result.ok) return fail(409, result.code);
    return {
      ok: true,
      bindingId: auth.binding.bindingId,
      leaseId: result.lease.leaseId,
      expiresAt: new Date(result.lease.expiresAt).toISOString(),
      ttlMs: LEASE_TTL_MS,
      renewAfterMs: LEASE_RENEW_AFTER_MS,
      revision: this.revision(auth.binding.bindingId),
    };
  }

  /**
   * Release this device's lease. Needs no tmux and no binding, so it works
   * when the pane or server is already gone. The agent keeps running.
   */
  disconnect(
    principal: Principal | undefined,
    body: { bindingId: string; leaseId: string },
  ): { ok: true; released: boolean } | Failure {
    if (principal?.kind !== "device" || !principal.deviceId) {
      return fail(403, "CONTROL_NOT_GRANTED", "DEVICE_CREDENTIAL_REQUIRED");
    }
    const released = this.leases.release(body.bindingId, principal.deviceId, body.leaseId);
    log.info("external_control.lease", {
      event: "disconnect",
      outcome: released ? "released" : "not_held",
      bindingId: body.bindingId,
      deviceId: principal.deviceId,
    });
    return { ok: true, released };
  }

  private replay(existing: ExternalControlReceipt, hash: string): InputResult {
    if (existing.requestHash !== hash) return fail(409, "OPERATION_CONFLICT");
    switch (existing.state) {
      case "accepted":
        return {
          ok: true,
          status: "accepted",
          operationId: existing.operationId,
          revision: existing.revision ?? 0,
          replayed: true,
        };
      case "rejected":
        return fail(409, existing.rejectCode ?? "REJECTED", undefined, { replayed: true });
      default:
        // pending (another request is dispatching it) or unknown: either way
        // the keys may have landed, and sending them again could repeat an Enter.
        return fail(409, "OUTCOME_UNKNOWN", existing.state, { operationId: existing.operationId });
    }
  }

  /** Run `fn` after every earlier write on this binding has settled. */
  private serialize<T>(bindingId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(bindingId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => undefined);
    this.queues.set(bindingId, tail);
    void tail.then(() => {
      if (this.queues.get(bindingId) === tail) this.queues.delete(bindingId);
    });
    return run;
  }

  /**
   * Type text or press one allowed key in the agent's pane.
   *
   * 200 means tmux accepted the command, not that the agent read it or acted
   * on it. An outcome that cannot be known is `OUTCOME_UNKNOWN` and is never
   * retried here; the client shows it to the user to review.
   */
  async input(
    sessionId: string,
    principal: Principal | undefined,
    body: InputBody,
  ): Promise<InputResult> {
    if (principal?.kind !== "device" || !principal.deviceId) {
      return fail(403, "CONTROL_NOT_GRANTED", "DEVICE_CREDENTIAL_REQUIRED");
    }
    const deviceId = principal.deviceId;
    const receipts = this.deps.receipts?.() ?? null;
    if (!receipts) return fail(503, "RECEIPTS_UNAVAILABLE");
    if (this.deps.rateLimit && !this.deps.rateLimit(deviceId)) return fail(429, "RATE_LIMITED");

    const hash = requestHash(body);
    const key = { deviceId, bindingId: body.bindingId, operationId: body.operationId };
    const seen = receipts.get(deviceId, body.bindingId, body.operationId, this.now());
    if (seen) return this.replay(seen, hash);

    return this.serialize(body.bindingId, async () => {
      // A concurrent duplicate may have settled while this one queued.
      const raced = receipts.get(deviceId, body.bindingId, body.operationId, this.now());
      if (raced) return this.replay(raced, hash);

      const auth = await this.authorizeInput(sessionId, principal, body.bindingId);
      if (!auth.ok) return auth;
      const { binding, config } = auth;
      if (!this.leases.check(binding.bindingId, deviceId, body.leaseId)) {
        const other = this.leases.heldFor(sessionId);
        return fail(
          409,
          other && other.deviceId !== deviceId ? "CONTROL_LEASE_HELD" : "LEASE_NOT_HELD",
        );
      }

      const reject = (code: string, reason?: string, extra?: Record<string, unknown>) => {
        receipts.insert(
          {
            ...key,
            sessionId,
            requestHash: hash,
            actionType: body.action.type,
            state: "rejected",
            rejectCode: code,
          },
          this.now(),
        );
        this.logInput(binding.bindingId, deviceId, body.action.type, `rejected:${code}`);
        return fail(409, code, reason, extra);
      };

      const revision = this.revision(binding.bindingId);
      if (body.expectedRevision !== revision) {
        return reject("REVISION_CHANGED", undefined, { revision });
      }
      if (binding.paneInMode) return reject("INPUT_CONTEXT_UNVERIFIED", "PANE_IN_MODE");

      // The user chose this action looking at a particular screen. If the pane
      // shows anything else now (a permission gate appeared, output moved on),
      // the choice is stale: they must look again.
      const deps = this.resolverDeps(config);
      let current: PaneScreen;
      try {
        current = await capturePane(deps.exec, binding.socketPath, binding.pane.paneId);
      } catch {
        return fail(503, "TMUX_UNAVAILABLE", "TMUX_UNAVAILABLE");
      }
      if (current.screenRevision !== body.screenRevision) {
        return reject("SCREEN_CHANGED", undefined, { screenRevision: current.screenRevision });
      }
      if (!(await this.stillBound(binding, deps))) {
        return reject("EXTERNAL_BINDING_STALE", "NOT_FOREGROUND");
      }

      // Pending first: if the process dies after this line, boot reads the
      // row as `unknown` rather than finding nothing and allowing a resend.
      if (
        !receipts.insert(
          {
            ...key,
            sessionId,
            requestHash: hash,
            actionType: body.action.type,
            state: "pending",
          },
          this.now(),
        )
      ) {
        const winner = receipts.get(deviceId, body.bindingId, body.operationId, this.now());
        return winner ? this.replay(winner, hash) : fail(409, "OUTCOME_UNKNOWN", "pending");
      }
      if (++this.inserts % RECEIPT_PRUNE_EVERY === 0) receipts.prune(this.now());

      try {
        await deps.exec(binding.socketPath, actionArgs(binding.pane.paneId, body.action));
      } catch (err) {
        // A timeout may have delivered the keys; a refusal from tmux did not.
        const known =
          err instanceof TmuxError && (err.code === "TMUX_NO_SERVER" || err.code === "TMUX_FAILED");
        if (known) {
          receipts.settle(key, { state: "rejected", rejectCode: "TMUX_UNAVAILABLE" }, this.now());
          this.logInput(binding.bindingId, deviceId, body.action.type, "rejected:TMUX_UNAVAILABLE");
          return fail(503, "TMUX_UNAVAILABLE", "TMUX_UNAVAILABLE");
        }
        receipts.settle(key, { state: "unknown" }, this.now());
        this.logInput(binding.bindingId, deviceId, body.action.type, "unknown");
        return fail(409, "OUTCOME_UNKNOWN", "unknown", { operationId: body.operationId });
      }
      const next = revision + 1;
      this.revisions.set(binding.bindingId, next);
      receipts.settle(key, { state: "accepted", revision: next }, this.now());
      this.remember(sessionId, binding);
      this.logInput(binding.bindingId, deviceId, body.action.type, "accepted");
      return { ok: true, status: "accepted", operationId: body.operationId, revision: next };
    });
  }

  /** Opaque ids and outcome only: never the text, never the screen. */
  private logInput(bindingId: string, deviceId: string, actionType: string, outcome: string) {
    log.info("external_control.input", { bindingId, deviceId, actionType, outcome });
  }

  private async stillBound(binding: ExternalBinding, deps: ResolverDeps): Promise<boolean> {
    try {
      const [panes, table, token] = await Promise.all([
        listPanes(deps.exec, binding.socketPath),
        deps.processTable(),
        deps.startToken(binding.agentPid),
      ]);
      const pane = panes.find((p) => p.paneId === binding.pane.paneId);
      if (!pane || pane.dead || pane.panePid !== binding.pane.panePid) return false;
      if (token !== binding.agentStartToken) return false;
      return verifyForeground(table, binding.agentPid, pane).ok;
    } catch {
      return false;
    }
  }
}
