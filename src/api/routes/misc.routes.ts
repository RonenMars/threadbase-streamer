import { spawn } from "node:child_process";
import { createHmac, timingSafeEqual } from "node:crypto";
import { type Context, Hono } from "hono";
import type { IncomingMessage } from "http";
import { hostname } from "os";
import { loadUpdateConfig } from "../../config/update-config";
import {
  DEFAULT_PUSH_TOKEN_KIND,
  isPushTokenKind,
  PUSH_TOKEN_KINDS,
  tokenState,
} from "../../db/repositories/push.repository";
import { E2EE_PROTOCOL_VERSION, own } from "../../e2ee/protocol";
import type { FeatureFlagSource } from "../../feature-flags";
import { readHandoffConfig } from "../../handoff/config";
import { installedTerminal } from "../../handoff/terminal";
import { getLogger } from "../../logger";
import { NotificationPrefsSchema } from "../../schemas/notification-prefs.schema";
import { serverIdentityPublicKey } from "../../server-identity";
import { describeMissingApnsCredentials } from "../../services/push/apnsClient";
import { liveActivityMetricsSnapshot } from "../../services/push/liveActivityMetrics";
import { testNotificationBody } from "../../services/push/notificationCopy";
import { getVersion } from "../../version";
import type { AppEnv } from "../app";
import { BodyTooLargeError, readRawBody } from "../handlers/http-helpers";
import { createRateLimiter } from "../rate-limit";
import type { ApiDeps } from "../types/api-deps";
import { ALREADY_HANDLED } from "./sessions.routes";

/**
 * Accept a finite timestamp, reject anything else.
 *
 * These arrive as JSON from a client, so a string, a NaN, or an Infinity is
 * reachable. Storing one would make a renewal deadline that never fires (or
 * fires immediately), so a bad value becomes "absent" rather than a poisoned
 * schedule.
 */
function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Ceiling on any JSON body `readJsonBody` accepts, enforced as bytes arrive
 * rather than after the whole request is buffered.
 *
 * Shared by all three callers (push register, push unregister, client-log)
 * rather than a per-route bound: none of them legitimately posts more than a
 * few KB, so one ceiling well above any real payload — and far below what
 * would pressure memory — covers all three. A release-build client shipping
 * this is the reason it's needed at all: a dev build behind Metro never sent
 * enough to matter.
 */
export const MAX_JSON_BODY_BYTES = 1024 * 1024; // 1 MiB

/** `.catch` for a body read that tolerates a bad body but not an oversized one. */
const nullUnlessTooLarge = (err: unknown): null => {
  if (err instanceof BodyTooLargeError) throw err;
  return null;
};

export function readJsonBody(
  req: IncomingMessage,
  maxBytes: number = MAX_JSON_BODY_BYTES,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let chunks: Buffer[] = [];
    let size = 0;
    let refused = false;
    req.on("data", (chunk: Buffer) => {
      if (refused) return;
      size += chunk.length;
      if (size > maxBytes) {
        // Stop buffering but keep draining, so a slow/chunked oversized body
        // doesn't grow memory further while the socket stays healthy enough
        // to carry the 413 back.
        refused = true;
        chunks = [];
        reject(new BodyTooLargeError("request body is too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (refused) return;
      try {
        const raw = Buffer.concat(chunks).toString("utf-8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function verifyWebhookSignature(body: string, header: string | undefined, secret: string): boolean {
  if (!header) return false;
  const provided = header.startsWith("sha256=") ? header.slice(7) : header;
  const expected = createHmac("sha256", secret).update(body).digest("hex");
  const a = Buffer.from(provided, "utf-8");
  const b = Buffer.from(expected, "utf-8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * What push this server can actually deliver.
 *
 * Reported on `GET /api/info` and `GET /api/push/health` so a client can hide an
 * affordance the server can never honour instead of registering tokens nothing
 * will ever send to. It cannot be inferred from `/api/push/health`'s `available`,
 * which reports whether the SQLite token store opened — that is `true` on a
 * server holding no APNs credentials at all.
 */
export interface PushCapability {
  /**
   * Live Activity (ActivityKit) push. True only when APNs credentials resolved
   * *and* the sender was wired, so it is the same fact the boot log reports as
   * `live_activity.enabled` / `live_activity.disabled`.
   */
  liveActivity: boolean;
  /**
   * Ordinary "your turn" notifications over Expo's relay (`WaitingInputNotifier`).
   * True when the notifier was wired, which needs only the push token store:
   * Expo holds the app's credentials, so no APNs key or env var is involved.
   * Independent of `liveActivity` — neither implies the other.
   */
  notifications: boolean;
  /**
   * The server stores and enforces per-device notification preferences
   * (`PATCH /api/push/preferences`, `POST /api/push/test`). Absent on an older
   * server, which is how a client tells "not supported" from "turned off".
   */
  preferences: boolean;
  /** The server accepts external-session turn-end subscriptions (`PUT`/`DELETE /api/push/subscriptions`, #1265). Absent on an older server. */
  subscriptions: boolean;
  /** Why `liveActivity` is false; absent when it is true. Names env vars, never values. */
  liveActivityReason?: string;
  /** Why `notifications` is false; absent when it is true. */
  notificationsReason?: string;
}

/**
 * Describe push capability for a client.
 *
 * `wired` is the server's own wiring state rather than a re-read of the
 * environment: credentials alone are not enough, since each notifier is only
 * built when the push token store opened too.
 */
export function describePushCapability(
  wired: { liveActivity: boolean; notifications: boolean },
  env: NodeJS.ProcessEnv = process.env,
): PushCapability {
  const capability: PushCapability = {
    liveActivity: wired.liveActivity,
    notifications: wired.notifications,
    preferences: wired.notifications,
    subscriptions: wired.notifications,
  };
  if (!wired.liveActivity) {
    // describeMissingApnsCredentials only explains a *credential* gap and
    // returns null once the credentials are complete — reachable here, because
    // an unavailable token store disables the feature with the key still set.
    capability.liveActivityReason =
      describeMissingApnsCredentials(env) ??
      "APNs credentials are set but the push token store is unavailable, so Live Activity " +
        "push is disabled.";
  }
  if (!wired.notifications) {
    capability.notificationsReason =
      "The push token store is unavailable (the SQLite cache failed to open), so " +
      "notifications cannot be sent.";
  }
  return capability;
}

/**
 * Envelope version this build speaks. The same number the pair QR carries as `v`.
 *
 * @deprecated Re-exported from `src/e2ee/protocol.ts`, which is the canonical
 * home: the record layer needs this constant and a crypto module importing a
 * Hono route module would invert the dependency direction (NONCE-DESIGN §4).
 * The name stays here because released call sites and tests import it from this
 * module.
 */
export { E2EE_PROTOCOL_VERSION };

/**
 * Whether this build has the E2EE code path at all.
 *
 * Deliberately a constant rather than the `e2ee` feature flag. `supported` means
 * "this build speaks the envelope" (specs/end-to-end-encryption/design.md §6.2),
 * which is a property of the build; whether a given deployment offers it is the
 * flag's job, and `describeE2eeCapability` below requires both. Reporting the
 * flag here would let an operator who switches it on advertise a handshake the
 * build cannot perform — a client would offer to re-pair for encryption and then
 * fail, which is exactly the half-landed break this negotiation exists to remove.
 *
 * True since Phase 2 landed the handshake. Enabling it for a deployment is still
 * a separate, opt-in act: set `THREADBASE_FEATURE_E2EE=1`, `--feature e2ee=true`,
 * or `feature_flags:` in server.yaml.
 *
 * Typed `boolean` rather than inferred so the `&&` below stays a real branch
 * instead of narrowing to a constant.
 */
const E2EE_SUPPORTED: boolean = true;

/**
 * Whether a client should encrypt to this server, and why not when it should not.
 *
 * The contract is `push`'s: additive, and **absent means "older server,
 * unknown"** rather than "unsupported". A client reads `enabled` to decide
 * whether to attempt a handshake — never `supported` alone, which only says the
 * code path exists.
 *
 * `required` is the stage-3 bit (refuse plaintext from *any* client) and is
 * false until that is an explicit product decision. It is reported rather than
 * omitted because an absent field means "unknown", and "unknown" is the wrong
 * answer to a question this server can answer.
 */
export interface E2eeCapability {
  supported: boolean;
  enabled: boolean;
  version: number;
  required: boolean;
  /**
   * This build accepts the WebSocket ticket as a `tb-ticket.<ticket>`
   * subprotocol offer and selects `threadbase-e2ee-v1`, which is the only way a
   * browser can present one. A property of the build, like `supported`. Absent
   * means an older server that only reads `X-TB-Ticket`: a browser client must
   * refuse encrypted pairing there rather than fall back to plaintext.
   */
  wsTicketSubprotocol: boolean;
  /** Why `enabled` is false while `supported` is true; absent otherwise. */
  reason?: string;
}

export function describeE2eeCapability(
  flagEnabled: boolean,
  /**
   * Which rung of the precedence chain decided the flag, when the caller knows
   * it. An operator who typed `--no-e2ee` and reads "set --feature e2ee=true"
   * has been answered with the wrong question; naming the rung that actually
   * decided is the difference between a reason and a template.
   */
  flagSource?: FeatureFlagSource,
): E2eeCapability {
  const enabled = E2EE_SUPPORTED && flagEnabled;
  const base = {
    supported: E2EE_SUPPORTED,
    enabled,
    version: E2EE_PROTOCOL_VERSION,
    required: false,
    wsTicketSubprotocol: true,
  };
  if (enabled) return base;
  return {
    ...base,
    // Always says why, including when `supported` is false. An operator who set
    // the flag and saw nothing happen has exactly one question, and a field that
    // goes absent in the case they hit is the field not answering it.
    reason: E2EE_SUPPORTED ? disabledReason(flagSource) : NO_HANDSHAKE_REASON,
  };
}

const NO_HANDSHAKE_REASON =
  "this build carries the capability negotiation but not yet the handshake it gates";

/**
 * The switch that turned encryption off, in the operator's own terms — the
 * thing they typed or set, never the resolver's rung name. Shared by the boot
 * warning and `/api/info` so the two never describe one switch two ways.
 *
 * `cli` covers both spellings of one switch — `--no-e2ee` and
 * `--feature e2ee=false` land on the same rung. `override` is unreachable for
 * `e2ee` today (the only override rung is `codexSystemPromptEnabled`) but the
 * type demands an answer, and this one is at least true.
 */
export const E2EE_OFF_SWITCH: Record<Exclude<FeatureFlagSource, "default">, string> = {
  cli: "--no-e2ee (or --feature e2ee=false)",
  env: "the THREADBASE_FEATURE_E2EE environment variable",
  yaml: "feature_flags: in server.yaml",
  override: "an explicit server configuration override",
};

/**
 * Why encryption is off, in the operator's own terms — names the actual rung
 * that decided it rather than collapsing every non-`cli` source into one
 * generic line (D-8's resolution: the env var can't be hidden from the
 * resolver, so `/api/info` names it plainly instead). `cli` says "for this
 * run", because a CLI option cannot outlive the command that typed it; the
 * `default` rung keeps the original text, which names the ways to turn it on.
 */
function disabledReason(source?: FeatureFlagSource): string {
  if (source === "cli") return `disabled by ${E2EE_OFF_SWITCH.cli} for this run`;
  if (source !== undefined && source !== "default") return `disabled by ${E2EE_OFF_SWITCH[source]}`;
  return (
    "disabled by the e2ee feature flag — set THREADBASE_FEATURE_E2EE=1, --feature e2ee=true, " +
    "or feature_flags: in server.yaml"
  );
}

// One line per process, not one per request: `/api/info` is polled, and this
// module has a 261 MB unrotated-log precedent to respect (CLAUDE.md).
let identityKeyFailureLogged = false;

/**
 * This server's identity public key, or `undefined` when the key file cannot be
 * read — which `JSON.stringify` renders as an absent field, exactly what the
 * `/api/info` contract says absent means.
 *
 * Deliberately different from the CLI's answer to the same failure. `/api/info`
 * is how a client discovers capabilities and renders its server list, so a
 * corrupt key file must cost verification and nothing else; turning it into a
 * 500 would take down the whole endpoint over a file unrelated to the rest of
 * the response. The pair banner throws instead, because a QR that cannot carry
 * `spk` is a QR worth refusing to print — and `serve` already degrades that
 * into a warn plus a QR-less banner (`cli/index.ts`).
 */
export function describeServerIdentityKey(): string | undefined {
  try {
    return serverIdentityPublicKey();
  } catch (err) {
    if (!identityKeyFailureLogged) {
      identityKeyFailureLogged = true;
      // Safe to interpolate: every error this can throw carries the file path
      // and fixed text, never the file's contents.
      getLogger("identity").error(
        `Server identity key unavailable, so /api/info will omit it: ${err instanceof Error ? err.message : String(err)}`,
        { event: "identity.unavailable" },
      );
    }
    return undefined;
  }
}

const clientLog = getLogger("client");

// A BCP 47 language tag ("he", "en-US", "zh-Hant-TW"), bounded.
const LOCALE_TAG_RE = /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{1,8}){0,4}$/;

type ClientLogEntry = {
  level?: "debug" | "info" | "warn" | "error";
  msg?: string;
  ts?: string;
  tag?: string;
  fields?: Record<string, unknown>;
};

/**
 * Requests per window this endpoint accepts per authenticated caller. A log
 * sink, not a handshake, so it's generous: legitimate batching (mobile
 * shipping slow-request timings) lands well under one request per second.
 * 120/min gives 2x headroom over "a batch every second" before refusing.
 */
export const CLIENT_LOG_RATE_LIMIT = 120;
export const CLIENT_LOG_RATE_WINDOW_MS = 60_000;

/** Entries beyond this in one batch are dropped, not logged. */
export const MAX_CLIENT_LOG_ENTRIES = 200;
/** Characters kept from an entry's `msg` before the rest is dropped. */
const MAX_CLIENT_LOG_MSG_LEN = 2000;
/** Characters kept from an entry's serialized `fields` before the rest is dropped. */
const MAX_CLIENT_LOG_FIELDS_LEN = 4000;

function truncateString(value: string, maxLen: number): string {
  return value.length > maxLen ? `${value.slice(0, maxLen)}…(truncated)` : value;
}

/**
 * `fields` is an arbitrary client-supplied object, unbounded in shape and
 * depth — stringifying it is what actually bounds the log line it ends up
 * inside, since a nested structure can be small in entry count but huge once
 * rendered.
 */
function truncateFields(
  fields: Record<string, unknown> | undefined,
  maxLen: number,
): Record<string, unknown> {
  if (!fields) return {};
  const serialized = JSON.stringify(fields);
  if (serialized.length <= maxLen) return fields;
  return { fieldsTruncated: truncateString(serialized, maxLen) };
}

/** Shown when a rotation lives in memory only and the next restart restores the old key. */
export const ROTATE_NOT_PERSISTED_WARNING =
  "Key rotated in memory only. The server was started with --api-key, so the " +
  "old key will be restored on restart. Remove --api-key and let the server " +
  "manage the key via ~/.threadbase/server.yaml for rotation to survive restarts.";

export const createMiscRoutes = (
  deps: Pick<
    ApiDeps,
    | "publicUrl"
    | "scanProfiles"
    | "relayUrl"
    | "sessionStore"
    | "handleListPeers"
    | "ptyAttachedIds"
    | "rotateApiKey"
    | "localNoAuth"
    | "pushRepo"
    | "liveActivityPushEnabled"
    | "expoPushEnabled"
    | "expoPushSender"
    | "featureFlagsConfig"
    | "flowCatalogue"
  > &
    // Optional so route tests can leave it out; the server always passes it.
    Partial<Pick<ApiDeps, "ptyManager">>,
) => {
  const app = new Hono<AppEnv>();

  app.get("/api/peers", async (c) => {
    await deps.handleListPeers(c.env.outgoing);
    return new Response(null, { status: ALREADY_HANDLED });
  });

  app.get("/api/info", (c) => {
    const ptyIds = deps.ptyAttachedIds();
    const handoff = readHandoffConfig();
    const terminalApp = handoff && installedTerminal(handoff.terminal);
    return c.json({
      version: getVersion(),
      machineName: hostname(),
      platform: process.platform,
      activeSessions: deps.sessionStore.list(ptyIds).filter((s) => s.status === "running").length,
      // Whether this run's PTYs live in the pty-host, so a streamer restart
      // leaves them running. The flag alone does not say: a failed attach
      // falls back to in-process PTYs, which a restart kills. scripts/deploy.sh
      // reads this to decide whether live sessions block a redeploy.
      ptyHost: deps.ptyManager?.isRemote() === true,
      publicUrl: deps.publicUrl,
      // Additive, and absent when the relay is off. A paired client adopts it
      // only from a sealed response, which is what makes it authoritative.
      ...(deps.relayUrl && { relayUrl: deps.relayUrl }),
      // Capability flag: this server serves /api/config/claude-flags. Additive —
      // older clients ignore it, and clients talking to an older server see it
      // absent and hide the UI rather than 404ing.
      claudeFlags: true,
      // Same contract: this server serves GET /api/config/feature-flags. Lives
      // here rather than behind /api/config (admin-only) so a read-only client
      // still learns the server supports flags even if it can't read values.
      featureFlags: true,
      // Same contract: this server serves GET /api/projects/summary, which the
      // Hub's grouped views need before they can draw a tree.
      projectSummary: true,
      // The paired-device registry lives in runtime.db, so it survives
      // `tb-streamer cache clear` and the integrity monitor's reset-and-rescan.
      // A client may only prefer its scoped device token over the shared API
      // key when this is true: on an older server the registry is inside
      // cache.db, where a documented troubleshooting step deletes it and every
      // device token with it. Absent means "old server, assume not durable".
      devicesDurable: true,
      // This server serves GET /api/recent-dirs, recorded at spawn and kept
      // across restarts. Absent on older servers, where mobile derives the list
      // from the live session list instead.
      recentDirs: true,
      // This server serves /api/pinned-dirs, the browse screen's pinned
      // folders. Absent on older servers, where mobile hides pinning.
      pinnedDirs: true,
      // This server serves /api/saved-items, the favorites list shared by every
      // paired device. Absent on older servers, where mobile keeps favorites local.
      savedItems: true,
      // This server answers an AskUserQuestion card's two Claude Code rows on
      // POST /api/sessions/:id/answer: "Chat about this" by label and free text as
      // { other }. Absent on older servers, where the same bodies are refused or
      // decline the question, so mobile hides both rows.
      questionOther: true,
      // `subagents_changed` carries `active` and is also sent when a sub-agent
      // stops running. Absent on older servers, where only `total` changes are
      // pushed, so a client must keep polling to notice a finish.
      subagentsActive: true,
      // Delivery capability, not endpoint support: whether this server can
      // actually send a push, so mobile can hide an affordance instead of
      // registering tokens nothing will ever send to. Absent on older servers,
      // which a client should read as "unknown", not "unavailable".
      push: describePushCapability({
        liveActivity: deps.liveActivityPushEnabled(),
        notifications: deps.expoPushEnabled(),
      }),
      // This server's long-term X25519 public key, base64url. The same value the
      // pair QR carries as `spk`, served here so an already-paired client can
      // learn it without re-scanning. Additive: absent means a server with no
      // readable identity key, which a client must read as "cannot verify this
      // server" — never as a reason to fail the rest of this response.
      serverIdentityKey: describeServerIdentityKey(),
      // Whether to encrypt to this server. Additive, same contract as `push`:
      // absent means an older server, which a client must read as "unknown" and
      // resolve as today's plaintext path — never as a reason to fail.
      e2ee: describeE2eeCapability(
        deps.featureFlagsConfig().values.e2ee,
        deps.featureFlagsConfig().sources.e2ee,
      ),
      // This build samples cheap host signals and pushes `host_pressure` when
      // the box is starved. Additive capability flag only — live readings stay
      // off this polled endpoint. Absent means an older server that never
      // samples. Informational: pressure never holds, kills, or refuses sessions.
      hostPressure: true,
      // Present only while MULTI_AGENT_FLOW is on, so a client knows to offer a
      // flow picker. true once a worker answered a catalogue read in this
      // process, and false again after a read fails: until then only `default`
      // can start. Absent means no multi-agent runs; a start then makes a
      // terminal session.
      ...(deps.flowCatalogue && { flows: deps.flowCatalogue.proven() }),
      // This server lists and fuzzy-searches a session's working tree relative to
      // its cwd: GET /api/sessions/:id/files and /files/search. Absent on older
      // servers, where mobile falls back to absolute-path /api/browse.
      sessionFiles: true,
      // Fixed-action picker navigation is available at POST /api/sessions/:id/raw-key.
      // Absent on older streamers, so mobile can explain the required update.
      rawKeys: true,
      // Provider-neutral prompt contract: normalized prompt events, opaque ids
      // and the atomic /prompt/answer route. A prompt_snapshot on subscribe
      // carries RETAINED prompts, terminal ones included — render on `state`,
      // not on presence — and an answer retry after that retention window is
      // answered 404 prompt_not_found rather than the recorded outcome.
      // multiQuestion: /prompt/answer takes a form with several questions. It can
      // answer 409 partly_answered: some keys went in, so atomicAnswer does not
      // hold for that one case and the user finishes the form in the terminal.
      promptContract: { schemaVersion: 1, atomicAnswer: true, multiQuestion: true },
      // POST /api/sessions/:id/handoff works here: macOS, `tb-streamer handoff
      // setup` enabled it, and its tmux still exists (or, with no tmux, the
      // configured terminal app does). Absent otherwise, so
      // mobile hides "Hand off to Terminal". openTerminal: the configured
      // terminal app is still on disk, so `{ openTerminal: true }` can open it.
      // tmux: the hand-off goes to tmux (true) or straight to a terminal app
      // (false, always on Windows); mobile reads an absent field as tmux.
      ...(handoff &&
        (handoff.tmuxPath || terminalApp) && {
          handoff: terminalApp
            ? {
                openTerminal: true,
                terminalName: terminalApp.name,
                tmux: handoff.tmuxPath !== null,
              }
            : { openTerminal: false, tmux: handoff.tmuxPath !== null },
        }),
    });
  });

  // Never `configDir`: a local path reveals the OS user and layout (#511).
  app.get("/api/profiles", (c) =>
    c.json(
      (deps.scanProfiles ?? []).map(({ id, label, emoji, enabled }) => ({
        id,
        label,
        emoji,
        enabled,
      })),
    ),
  );

  app.post("/api/auth/rotate", (c) => {
    // Block rotation when localNoAuth is on — any localhost process could
    // call this and lock out the legitimate owner.
    if (deps.localNoAuth) {
      return c.json({ error: "key rotation is disabled while localNoAuth is active" }, 403);
    }
    const { newKey, persisted } = deps.rotateApiKey();
    return c.json({
      apiKey: newKey,
      persisted,
      ...(persisted ? {} : { warning: ROTATE_NOT_PERSISTED_WARNING }),
    });
  });

  // Push registration (C7). This was a no-op returning { ok: true }: mobile
  // registered, got success, and nothing was stored — so no notification could
  // ever be delivered and no failure could be observed. The client had no way
  // to discover that its "successful" registration meant nothing.
  app.post("/api/push/register", async (c) => {
    // Read the raw Node request like the sibling routes do — Hono's c.req.json()
    // does not see a body on this server's request plumbing.
    const body = (await readJsonBody(c.env.incoming).catch(nullUnlessTooLarge)) as {
      token?: unknown;
      platform?: unknown;
      deviceId?: unknown;
      kind?: unknown;
      activityId?: unknown;
      sessionId?: unknown;
      expiresAt?: unknown;
      staleDate?: unknown;
      startedAt?: unknown;
      serverId?: unknown;
      locale?: unknown;
      notificationPrefs?: unknown;
      notificationFeatures?: unknown;
    } | null;
    const token = body?.token;
    const platform = body?.platform;
    // The id the client files this server under, echoed back in the push so a
    // tap opens the right server. Absent from older clients, which is fine.
    // Bounded and charset-checked because it is stored and sent to a third
    // party (Expo) verbatim.
    const clientServerId = body?.serverId;
    if (
      clientServerId !== undefined &&
      (typeof clientServerId !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(clientServerId))
    ) {
      return c.json({ error: "serverId must be 1-128 characters of [A-Za-z0-9_.:-]" }, 400);
    }
    // The app's display language, so pushes arrive in it. Stored and sent on
    // to Expo, hence the shape check. A build that predates the field still
    // gets its device language from Accept-Language (iOS sends one).
    const bodyLocale = body?.locale;
    if (
      bodyLocale !== undefined &&
      (typeof bodyLocale !== "string" || !LOCALE_TAG_RE.test(bodyLocale))
    ) {
      return c.json({ error: "locale must be a BCP 47 language tag" }, 400);
    }
    // Optional: a build that predates preferences sends none and keeps getting
    // everything. Validated here because it is stored and later drives sends.
    const parsedPrefs =
      body?.notificationPrefs === undefined
        ? undefined
        : NotificationPrefsSchema.safeParse(body.notificationPrefs);
    if (parsedPrefs && !parsedPrefs.success) {
      return c.json(
        { error: `Invalid notificationPrefs: ${parsedPrefs.error.issues[0]?.message}` },
        400,
      );
    }
    // What this app build supports (e.g. `attention-v1`: it created the
    // Android channels a push may name). Stored and sent on as fields to Expo,
    // hence the bound. Unknown names are kept: a newer app may list features
    // this server has not heard of.
    const features = body?.notificationFeatures;
    if (
      features !== undefined &&
      (!Array.isArray(features) ||
        features.length > 16 ||
        !features.every((f) => typeof f === "string" && /^[a-z0-9.-]{1,32}$/.test(f)))
    ) {
      return c.json(
        { error: "notificationFeatures must be up to 16 names of [a-z0-9.-]{1,32}" },
        400,
      );
    }
    const headerLocale = own(c.env.incoming.headers, "accept-language")?.split(/[,;]/)[0]?.trim();
    const locale =
      bodyLocale ?? (headerLocale && LOCALE_TAG_RE.test(headerLocale) ? headerLocale : null);

    if (typeof token !== "string" || token.length === 0) {
      return c.json({ error: "Missing token" }, 400);
    }
    if (platform !== "ios" && platform !== "android") {
      return c.json({ error: "platform must be 'ios' or 'android'" }, 400);
    }

    // Omitted kind means a client that predates Live Activities, which can only
    // be registering an Expo relay token. Released clients cannot be
    // force-updated, so this default is what keeps them working.
    const kind = body?.kind === undefined ? DEFAULT_PUSH_TOKEN_KIND : body.kind;
    if (!isPushTokenKind(kind)) {
      // Reject rather than silently coercing to Expo: an ActivityKit token
      // stored as Expo is rejected by the relay at send time with nothing at
      // registration time to explain why.
      return c.json(
        { error: `kind must be one of ${PUSH_TOKEN_KINDS.join(", ")}`, code: "INVALID_KIND" },
        400,
      );
    }
    // A per-activity token without its activity id cannot be targeted for an
    // update or an end, so it would be stored and never usable.
    if (kind === "liveactivity_update" && typeof body?.activityId !== "string") {
      return c.json(
        {
          error: "activityId is required for kind 'liveactivity_update'",
          code: "MISSING_ACTIVITY",
        },
        400,
      );
    }

    const repo = deps.pushRepo();
    if (!repo) {
      // Report honestly rather than claiming success we cannot back — the exact
      // failure mode this endpoint used to have.
      return c.json({ error: "Push registration is unavailable", code: "STORE_UNAVAILABLE" }, 503);
    }

    // The device id comes from the authenticated principal, not from the body.
    // A client-chosen id is unverified and tb-mobile sent its own install UUID,
    // which matches no row in `devices` — so every token was attributed to a
    // device that does not exist and the revoke cascade below would delete
    // nothing. The body is still honoured for the shared api key, which names no
    // device of its own. Register upserts by token and the upsert takes the new
    // device_id whenever it is non-null, so rows written under the old handler
    // heal on the next registration rather than needing a migration.
    const principal = c.get("principal");
    const deviceId =
      principal?.kind === "device" && principal.deviceId
        ? principal.deviceId
        : typeof body?.deviceId === "string"
          ? body.deviceId
          : null;

    repo.register({
      token,
      platform,
      deviceId,
      kind,
      activityId: typeof body?.activityId === "string" ? body.activityId : null,
      sessionId: typeof body?.sessionId === "string" ? body.sessionId : null,
      expiresAt: numberOrNull(body?.expiresAt),
      staleDate: numberOrNull(body?.staleDate),
      startedAt: numberOrNull(body?.startedAt),
      clientServerId,
      locale,
      notificationPrefs: parsedPrefs?.data,
      notificationFeatures: features as string[] | undefined,
    });
    return c.json({ ok: true });
  });

  /**
   * Change one token's notification preferences without re-registering it.
   *
   * Its own route because registering resets failure_streak and revoked_at:
   * toggling a switch through it would wipe the delivery-health state the
   * health screen reports. Same device-ownership rule as the delete below; the
   * shared api key names no device and may set any token.
   *
   * 404 rather than the delete's idempotent 204: a client whose token is not
   * registered here yet must find out its preferences were NOT stored, so it
   * can register with them. A token owned by another device answers the same
   * 404 so this cannot be used to probe for tokens.
   */
  app.patch("/api/push/preferences", async (c) => {
    const body = (await readJsonBody(c.env.incoming).catch(nullUnlessTooLarge)) as {
      token?: unknown;
      prefs?: unknown;
    } | null;
    const token = body?.token;
    if (typeof token !== "string" || token.length === 0) {
      return c.json({ error: "Missing token" }, 400);
    }
    const prefs = NotificationPrefsSchema.safeParse(body?.prefs);
    if (!prefs.success) {
      return c.json({ error: `Invalid prefs: ${prefs.error.issues[0]?.message}` }, 400);
    }
    const repo = deps.pushRepo();
    if (!repo) {
      return c.json({ error: "Push registration is unavailable", code: "STORE_UNAVAILABLE" }, 503);
    }
    const principal = c.get("principal");
    const deviceId = principal?.kind === "device" && principal.deviceId ? principal.deviceId : null;
    if (!repo.setPrefs(token, prefs.data, deviceId)) {
      return c.json({ error: "Unknown token", code: "TOKEN_NOT_FOUND" }, 404);
    }
    return c.body(null, 204);
  });

  /**
   * Send one real push to a token the caller owns, ignoring its preferences.
   *
   * The settings screen's test button used to schedule a LOCAL notification,
   * which proves the phone can show a banner and nothing about whether this
   * server can reach it. This goes through Expo like every other push and
   * reports what came back, so a failing relay or a dead token is visible.
   * Preferences are bypassed on purpose: a test muted by the user's own quiet
   * hours would answer "does delivery work?" with silence.
   */
  app.post("/api/push/test", async (c) => {
    const body = (await readJsonBody(c.env.incoming).catch(nullUnlessTooLarge)) as {
      token?: unknown;
    } | null;
    const token = body?.token;
    if (typeof token !== "string" || token.length === 0) {
      return c.json({ error: "Missing token" }, 400);
    }
    const repo = deps.pushRepo();
    const sender = deps.expoPushSender();
    if (!repo || !sender) {
      return c.json(
        { error: "Push notifications are unavailable", code: "STORE_UNAVAILABLE" },
        503,
      );
    }
    const principal = c.get("principal");
    const row = repo.get(token);
    const ownedElsewhere =
      principal?.kind === "device" &&
      principal.deviceId &&
      row?.device_id != null &&
      row.device_id !== principal.deviceId;
    if (!row || ownedElsewhere) {
      return c.json({ error: "Unknown token", code: "TOKEN_NOT_FOUND" }, 404);
    }
    if (row.kind !== "expo") {
      return c.json(
        { error: "Only Expo tokens can receive a test push", code: "INVALID_KIND" },
        400,
      );
    }

    const outcome = await sender.sendTo([row], (locale) => ({
      title: "Threadbase",
      body: testNotificationBody(locale),
      data: { kind: "test" },
      sound: "default",
      priority: "high",
    }));
    // Re-read: the send just recorded success or failure against the row, and
    // that state is the answer the caller wants.
    const after = repo.get(token);
    return c.json({
      ok: outcome.succeeded > 0,
      attempted: outcome.attempted,
      succeeded: outcome.succeeded,
      state: after ? tokenState(after) : "revoked",
    });
  });

  /**
   * Unregister a token.
   *
   * Same auth as register — `/api/push` maps to the `notifications` capability
   * in `requiredCapability()`, which matches on path prefix and so classifies
   * every method on it. An unauthenticated caller gets 401 and a read-only
   * device 403, without a rule of its own.
   *
   * A device principal may only retire its own tokens (or an unattributed one
   * left by the old register handler). The shared api key names no device, so it
   * deletes by token alone — it is the owner's credential, and scoping it would
   * leave a token nothing could ever remove.
   *
   * 204 and idempotent: an unknown token is already the state the caller asked
   * for. Answering 404 would make a retry after a dropped response look like a
   * failure and strand the client's local state. `kind` is accepted and ignored
   * — the token is the primary key, so it names exactly one row whatever kind
   * the client believes it to be.
   */
  app.delete("/api/push/register", async (c) => {
    // Raw Node request like the sibling routes — Hono's c.req.json() does not
    // see a body on this server's request plumbing.
    const body = (await readJsonBody(c.env.incoming).catch(nullUnlessTooLarge)) as {
      token?: unknown;
    } | null;
    const token = body?.token;
    if (typeof token !== "string" || token.length === 0) {
      return c.json({ error: "Missing token" }, 400);
    }

    const repo = deps.pushRepo();
    if (!repo) {
      return c.json({ error: "Push registration is unavailable", code: "STORE_UNAVAILABLE" }, 503);
    }

    const principal = c.get("principal");
    // Return values deliberately ignored: deleting nothing is success here.
    if (principal?.kind === "device" && principal.deviceId) {
      repo.deleteTokenForDevice(token, principal.deviceId);
    } else {
      repo.deleteToken(token);
    }
    return c.body(null, 204);
  });

  /**
   * Subscribe a registered token to turn-end pushes for one external session
   * (#1265), or drop that subscription.
   *
   * `conversationId` is the external session row's `id`. Both verbs are
   * idempotent (204): a repeat PUT refreshes the retention clock, a DELETE of
   * nothing is already the state asked for. A token this server does not know,
   * or one another device owns, answers 404 on PUT so the client learns the
   * subscription was NOT stored (same rule as PATCH /api/push/preferences);
   * the shared api key names no device and may use any token.
   */
  const subscriptionRoute = (store: boolean) => async (c: Context<AppEnv>) => {
    const body = (await readJsonBody(c.env.incoming).catch(nullUnlessTooLarge)) as {
      token?: unknown;
      conversationId?: unknown;
    } | null;
    const { token, conversationId } = body ?? {};
    if (typeof token !== "string" || token.length === 0) {
      return c.json({ error: "Missing token" }, 400);
    }
    if (typeof conversationId !== "string" || !/^[\w.-]{1,128}$/.test(conversationId)) {
      return c.json({ error: "Missing or invalid conversationId" }, 400);
    }
    const repo = deps.pushRepo();
    if (!repo) {
      return c.json({ error: "Push registration is unavailable", code: "STORE_UNAVAILABLE" }, 503);
    }
    const principal = c.get("principal");
    const row = repo.get(token);
    const ownedElsewhere =
      principal?.kind === "device" &&
      principal.deviceId &&
      row?.device_id != null &&
      row.device_id !== principal.deviceId;
    if (!store) {
      if (row && !ownedElsewhere) repo.unsubscribe(token, conversationId);
      return c.body(null, 204);
    }
    if (!row || ownedElsewhere || !repo.subscribe(token, conversationId)) {
      return c.json({ error: "Unknown token", code: "TOKEN_NOT_FOUND" }, 404);
    }
    return c.body(null, 204);
  };
  app.put("/api/push/subscriptions", subscriptionRoute(true));
  app.delete("/api/push/subscriptions", subscriptionRoute(false));

  // Delivery health for every registered token. Never echoes a token back — it
  // is a delivery credential, and this endpoint exists to explain state, not to
  // hand out secrets.
  app.get("/api/push/health", (c) => {
    // `available` keeps its original meaning — "the token store opened" — because
    // released mobile builds render it verbatim as "Push store is available /
    // unavailable (registration cannot persist)". Retargeting it at credentials
    // would make every credential-less server tell users their registrations do
    // not persist, which is false. Credential state is the additive `push` object.
    const push = describePushCapability({
      liveActivity: deps.liveActivityPushEnabled(),
      notifications: deps.expoPushEnabled(),
    });
    const repo = deps.pushRepo();
    // Additive: lifecycle counts since this process started (#509).
    const liveActivityMetrics = liveActivityMetricsSnapshot();
    if (!repo) return c.json({ tokens: [], available: false, push, liveActivityMetrics });
    return c.json({ tokens: repo.listHealth(), available: true, push, liveActivityMetrics });
  });

  // Webhook for auto-update. Triggered by the release CI (or any caller that
  // knows webhook_secret) to make this server pull the new release without
  // waiting for the next poll. Enabled only when webhook_secret is set in
  // ~/.threadbase/update.yaml. HMAC-SHA256 of the raw body using that secret
  // must match the X-Threadbase-Signature header.
  app.post("/api/__update", async (c) => {
    const cfg = loadUpdateConfig();
    if (!cfg?.webhook_secret) {
      return c.json({ error: "webhook disabled" }, 404);
    }

    let body: string;
    try {
      body = (await readRawBody(c.env.incoming)).toString("utf-8");
    } catch {
      return c.json({ error: "could not read body" }, 400);
    }

    const sig = c.req.header("x-threadbase-signature");
    if (!verifyWebhookSignature(body, sig, cfg.webhook_secret)) {
      return c.json({ error: "invalid signature" }, 401);
    }

    const cliPath = process.argv[1];
    if (!cliPath) {
      return c.json({ error: "cannot resolve updater path" }, 500);
    }
    const child = spawn(process.execPath, [cliPath, "update", "--force"], {
      detached: true,
      stdio: "ignore",
    });
    child.unref();

    return c.json({ accepted: true, pid: child.pid }, 202);
  });

  const clientLogRateLimit = createRateLimiter({
    limit: CLIENT_LOG_RATE_LIMIT,
    windowMs: CLIENT_LOG_RATE_WINDOW_MS,
  });

  app.post("/api/__client-log", async (c) => {
    const principal = c.get("principal");
    const rateLimitKey =
      principal?.kind === "device" && principal.deviceId
        ? `device:${principal.deviceId}`
        : "legacy";
    if (!clientLogRateLimit(rateLimitKey)) {
      return c.json({ ok: false, error: "rate limited" }, 429);
    }

    const ua = c.req.header("user-agent") ?? "";
    let body: { entries?: ClientLogEntry[] } = {};
    try {
      body = (await readJsonBody(c.env.incoming)) as { entries?: ClientLogEntry[] };
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        return c.json({ ok: false, error: "request body is too large" }, 413);
      }
      return c.json({ ok: false, error: "invalid json" }, 400);
    }
    const entries = (Array.isArray(body.entries) ? body.entries : []).slice(
      0,
      MAX_CLIENT_LOG_ENTRIES,
    );
    for (const e of entries) {
      const level =
        e.level === "debug" || e.level === "warn" || e.level === "error" ? e.level : "info";
      const msg = truncateString(e.msg ?? "", MAX_CLIENT_LOG_MSG_LEN);
      clientLog[level](`[client] ${e.tag ?? "log"}: ${msg}`, {
        clientTs: e.ts,
        tag: e.tag,
        ua,
        ...truncateFields(e.fields, MAX_CLIENT_LOG_FIELDS_LEN),
      });
    }
    return c.json({ ok: true, accepted: entries.length });
  });

  return app;
};
