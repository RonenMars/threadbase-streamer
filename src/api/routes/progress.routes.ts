// src/api/routes/progress.routes.ts
//
// Webhook receiver for worker → tb-streamer progress events.
//
// Auth: header X-Progress-Signature = hex HMAC-SHA256(secret, `${timestamp}.${rawBody}`),
// where timestamp is the unix-seconds X-Timestamp header. The timestamp is
// covered by the signature, so a captured request cannot be replayed with a
// fresh header, and one outside the skew window is refused. No legacy
// body-only signature is accepted.
// Auth bypass: the auth middleware skips this prefix because validation
// happens inside the handler (mirrors /api/__update).
//
// Idempotency: per-session LRU on the ManagedSession record. Duplicates
// return 200 with deduped:true and do not broadcast.

import crypto from "node:crypto";
import type {
  AgentOutputPayload,
  GateClosedPayload,
  GateOpenPayload,
  ProgressEvent,
  Stage,
} from "@threadbase-sh/agent-types";
import { Hono } from "hono";
import {
  bestEffort,
  closeSignoffGate,
  endSignoffPrompt,
  signoffAnswerAdapter,
  signoffPromptDraft,
} from "../../agent/signoff-prompt";
import { agentRunsFor } from "../../db/repositories/agent-runs.repository";
import { getLogger } from "../../logger";
import type { PendingPermission } from "../../server-wiring";
import type { WaitingInputNotifier } from "../../services/push/waitingInputNotifier";
import { permissionGateKey } from "../../services/questions/detectPermissionGate";
import type { RunRelay, SessionStatus, WSMessage } from "../../types";
import type { AppEnv } from "../app";
import { readRawBody } from "../handlers/http-helpers";
import type { ApiDeps } from "../types/api-deps";

interface AgentDeps {
  sessionStore: {
    getManaged: (sessionId: string) => {
      id: string;
      progressDedupeIds?: { hasSeen: (id: string) => boolean };
      currentTurnId?: string | null;
      stoppedTurnId?: string;
    } | null;
    updateManaged: (
      sessionId: string,
      updates: { status: SessionStatus } | (RunRelay & { eventTurnId?: string }),
    ) => unknown;
    get: (sessionId: string, ptyAttachedIds: Set<string>) => unknown;
  };
  wsHub: { broadcast: (m: WSMessage) => void };
  conversationWriter: {
    appendAssistantTurn: (a: {
      sessionId: string;
      turnId: string;
      content: string;
      reviewerOverruled?: boolean;
    }) => Promise<void>;
    appendFailedTurn: (a: { sessionId: string; turnId: string; reason: string }) => Promise<void>;
  } | null;
  agentConfig: {
    enabled: boolean;
    webhook: { hmacSecret: string; timestampSkewSeconds: number };
    dedupe: { perSessionCapacity: number };
  };
}

const log = getLogger("agent.progress");

function verifySignature(
  timestamp: string,
  rawBody: Buffer,
  signature: string,
  secret: string,
): boolean {
  if (!signature || signature.length === 0) return false;
  const expected = crypto
    .createHmac("sha256", secret)
    .update(`${timestamp}.`)
    .update(rawBody)
    .digest("hex");
  if (expected.length !== signature.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
  } catch {
    return false;
  }
}

/** Unix seconds, digits only. A missing or unparseable header is outside the window. */
function isWithinSkew(timestampHeader: string | undefined, skewSeconds: number): boolean {
  if (!timestampHeader || !/^\d+$/.test(timestampHeader)) return false;
  const now = Math.floor(Date.now() / 1000);
  return Math.abs(now - Number(timestampHeader)) <= skewSeconds;
}

/** The role an event without a step implies, as a pre-1.2.0 worker sends it. */
function stageToRole(stage: Stage | string | undefined): "worker" | "reviewer" | "signoff" {
  if (stage === "review") return "reviewer";
  if (stage === "sign-off") return "signoff";
  return "worker";
}

export const createProgressRoutes = (deps: ApiDeps & AgentDeps) => {
  const app = new Hono<AppEnv>();

  app.post("/sessions/:sessionId/progress", async (c) => {
    if (!deps.agentConfig.enabled) {
      return c.json({ error: "multi-agent mode not enabled" }, 404);
    }
    const sessionId = c.req.param("sessionId");
    const session = deps.sessionStore.getManaged(sessionId);
    if (!session) {
      return c.json({ error: "unknown session" }, 404);
    }

    // Read raw body from the underlying Node IncomingMessage stream — mirrors
    // /api/__update. Hono's c.req.arrayBuffer() returns empty when the request
    // arrives via @hono/node-server's bindings, leaving HMAC verification with
    // the wrong byte buffer. In tests (app.request), c.env.incoming is absent
    // and arrayBuffer() works fine — fall back to it.
    let rawBuf: Buffer;
    try {
      const incoming = c.env?.incoming;
      rawBuf = incoming ? await readRawBody(incoming) : Buffer.from(await c.req.arrayBuffer());
    } catch {
      return c.json({ error: "could not read body" }, 400);
    }
    const sigHeader = c.req.header("x-progress-signature") ?? "";
    const timestamp = c.req.header("x-timestamp");
    if (!isWithinSkew(timestamp, deps.agentConfig.webhook.timestampSkewSeconds)) {
      return c.json({ error: "stale or missing timestamp" }, 401);
    }
    if (
      !verifySignature(timestamp as string, rawBuf, sigHeader, deps.agentConfig.webhook.hmacSecret)
    ) {
      return c.json({ error: "unauthorized" }, 401);
    }

    let event: ProgressEvent;
    try {
      event = JSON.parse(rawBuf.toString("utf8")) as ProgressEvent;
    } catch {
      return c.json({ error: "bad json" }, 400);
    }
    if (!event.eventId || !event.sessionId || !event.turnId) {
      return c.json({ error: "missing required fields" }, 400);
    }

    // Dedupe (per spec §7.1). If the session lacks a dedupe map (e.g., it was
    // created in PTY mode and re-used), the receiver still works — every event
    // is treated as new.
    if (session.progressDedupeIds?.hasSeen(event.eventId)) {
      return c.json({ ok: true, deduped: true }, 200);
    }

    // A cancel ended this run itself before it reported (AE25): whatever the
    // worker sends for it now would reopen a turn the person already left.
    if (event.turnId === session.stoppedTurnId && event.turnId !== session.currentTurnId) {
      log.info("dropped an event for a stopped run", {
        sessionId,
        turnId: event.turnId,
        eventId: event.eventId,
      });
      return c.json({ ok: true, dropped: true }, 200);
    }

    // Relayed field for field (KTD16): the streamer names no step id or kind,
    // so a step the worker invents later reaches the app unchanged.
    const relay: RunRelay = {
      ...(event.flow && { flow: event.flow }),
      ...(event.step && { step: event.step }),
      ...(event.ending && { ending: event.ending }),
    };
    deps.sessionStore.updateManaged(sessionId, { ...relay, eventTurnId: event.turnId });
    if (event.ending) {
      try {
        agentRunsFor(deps.runtimeStore?.() ?? null)?.recordEnding(
          sessionId,
          event.turnId,
          event.ending,
        );
      } catch (err) {
        log.warn("could not record the run's ending", { sessionId, turnId: event.turnId, err });
      }
    }

    const setStatus = (status: SessionStatus): void => {
      deps.sessionStore.updateManaged(sessionId, { status });
      const updated = deps.sessionStore.get(sessionId, deps.ptyAttachedIds());
      if (updated) deps.wsHub.broadcast({ type: "session_update", session: updated } as WSMessage);
    };
    // A sign-off gate is a permission card, held in the same map the PTY gates
    // use, so a phone that subscribes later gets it replayed. `agentTurnId`
    // marks it as the worker's: the answer route signals instead of typing.
    // The same gate is also a registry prompt (signoff-prompt.ts), ended here
    // with the card.
    const closeGate = (state: "resolved" | "expired" | "cancelled", reason: string): void =>
      closeSignoffGate(deps, sessionId, state, reason);
    const openGateId = (): string | undefined => {
      const gate = deps.pendingPermission.get(sessionId);
      return gate?.agentTurnId ? gate.gateId : undefined;
    };

    // ─── Translate to WSMessage and broadcast ───────────────────────────
    if (event.type === "stage_transition") {
      const msg: WSMessage = {
        type: "session_update",
        sessionId: event.sessionId,
        // turnId disambiguates which turn this stage applies to. Critical
        // for `queued` (identifies the waiting turn) and `rework` (with
        // reworkAttempt). Existing single-turn consumers can ignore it.
        turnId: event.turnId,
        // Existing session_update consumers expect status; we leave it
        // undefined here (stage is the new-only field).
        stage: event.stage,
        reworkAttempt: event.reworkAttempt,
        stalledSinceMs: 0,
        ...relay,
      } as WSMessage;
      deps.wsHub.broadcast(msg);
    } else if (event.type === "agent_output") {
      const payload = (event.payload ?? {}) as unknown as AgentOutputPayload;
      const msg: WSMessage = {
        type: "agent_output",
        sessionId: event.sessionId,
        turnId: event.turnId,
        role: event.step?.role ?? stageToRole(event.stage),
        content: payload.content ?? "",
        partial: payload.partial,
        reviewerOverruled: payload.reviewerOverruled,
        stage: event.stage,
        reworkAttempt: event.reworkAttempt,
        ...relay,
      } as WSMessage;
      deps.wsHub.broadcast(msg);

      // Persist final answer to JSONL.
      if (event.stage === "done" && deps.conversationWriter && payload.content) {
        await deps.conversationWriter.appendAssistantTurn({
          sessionId: event.sessionId,
          turnId: event.turnId,
          content: payload.content,
          reviewerOverruled: payload.reviewerOverruled,
        });
      }

      // A finished turn has no gate left to answer, even if its gate_closed
      // never came. Only the prompt ends: the card is left as it always was.
      const pending = deps.pendingPermission.get(sessionId);
      if (event.stage === "done" && pending?.agentTurnId === event.turnId) {
        endSignoffPrompt(
          deps.promptRegistry,
          sessionId,
          pending.promptId,
          "cancelled",
          "turn_done",
        );
      }

      // Release the session lock when the turn completes (spec §6).
      if (event.stage === "done" && session.currentTurnId === event.turnId) {
        (session as { currentTurnId: string | null }).currentTurnId = null;
        setStatus("waiting_input");
      }
    } else if (event.type === "gate_open") {
      const payload = event.payload as unknown as GateOpenPayload;
      const gate: PendingPermission = {
        prompt: payload.prompt,
        ...(payload.detail ? { detail: payload.detail } : {}),
        options: payload.options.map((label, i) => ({ index: i + 1, label })),
        gateId: payload.gateId,
        agentTurnId: event.turnId,
        ...relay,
      };
      const prior = deps.pendingPermission.get(sessionId);
      if (prior?.agentTurnId && prior.gateId === gate.gateId) {
        // The same gate sent again keeps its one prompt.
        gate.promptId = prior.promptId;
      } else {
        // Rework asks again under a new gateId: the old prompt is replaced.
        if (prior?.agentTurnId) {
          endSignoffPrompt(deps.promptRegistry, sessionId, prior.promptId, "cancelled", "replaced");
        }
        gate.promptId = bestEffort(
          sessionId,
          "open",
          () =>
            deps.promptRegistry.open(
              signoffPromptDraft(sessionId, gate),
              signoffAnswerAdapter(sessionId, deps.pendingPermission, deps.agentClient),
            ).promptId,
        );
        // A card that needs the person sends the needs-you push, in the
        // notifier's fixed copy: never the question, its options, or the
        // flow's words. Closing first lets a new gate push again.
        const notifier = deps.waitingInputNotifier?.();
        const pushSession = notifier && deps.sessionStore.get(sessionId, deps.ptyAttachedIds());
        if (pushSession) {
          const session = pushSession as Parameters<WaitingInputNotifier["onPrompt"]>[0];
          const question = payload.intent === "question";
          const kind = question ? "question" : "permission";
          void notifier.onPrompt(session, kind, false);
          void notifier.onPrompt(
            session,
            kind,
            true,
            question ? { optionCount: payload.options.length } : {},
          );
        }
      }
      const contentKey = permissionGateKey(gate);
      deps.pendingPermission.set(sessionId, gate);
      deps.pendingPermissionKey.set(sessionId, contentKey);
      const { agentTurnId: _, promptId: __, ...card } = gate;
      deps.wsHub.broadcast({ type: "permission", sessionId, ...card, contentKey });
      setStatus("waiting_input");
    } else if (event.type === "gate_closed") {
      const payload = event.payload as unknown as GateClosedPayload;
      // A close for an earlier card (rework asks again under a new id) must
      // not retire the one on screen.
      if (openGateId() === payload.gateId) {
        closeGate(
          payload.timedOut ? "expired" : "resolved",
          payload.timedOut ? "gate_timeout" : "gate_closed",
        );
        setStatus("running");
      }
    } else if (event.type === "terminal_failure") {
      if (openGateId()) closeGate("cancelled", "turn_failed");
      const reason = (event.payload as { reason?: string } | undefined)?.reason ?? "unknown";
      // Written before the frame, so a client that refetches on it finds the
      // row. Only for the running turn: a late failure for an earlier turn,
      // or one after `done`, is not this session's answer.
      if (session.currentTurnId === event.turnId && deps.conversationWriter) {
        try {
          await deps.conversationWriter.appendFailedTurn({
            sessionId,
            turnId: event.turnId,
            reason,
          });
        } catch (err) {
          // A failed write must not keep the turn lock held.
          log.warn("could not save the failed turn", { sessionId, turnId: event.turnId, err });
        }
      }
      const msg: WSMessage = {
        type: "turn_failure",
        sessionId: event.sessionId,
        turnId: event.turnId,
        reason,
        ...relay,
      } as WSMessage;
      deps.wsHub.broadcast(msg);

      // Release the session lock on failure (spec §6).
      if (session.currentTurnId === event.turnId) {
        (session as { currentTurnId: string | null }).currentTurnId = null;
        setStatus("waiting_input");
      }
    }

    return c.json({ ok: true }, 200);
  });

  return app;
};
