import type { FlowDefinition } from "@threadbase-sh/agent-types";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { nanoid } from "nanoid";
import { z } from "zod";
import {
  conflictResult,
  launchAgentSession,
  prepareAgentSession,
} from "../../agent/handle-start-agent-session";
import { type AgentRun, REQUEST_TTL_MS } from "../../db/repositories/agent-runs.repository";
import { getLogger } from "../../logger";
import { AgentStartBodySchema } from "../../schemas/sessionStart.schema";
import { runRequestBody } from "../../services/push/notificationCopy";
import { ATTENTION_V1 } from "../../services/push/waitingInputNotifier";
import type { AppEnv } from "../app";
import { BodyTooLargeError } from "../handlers/http-helpers";
import type { ApiDeps } from "../types/api-deps";
import { readJsonBody } from "./misc.routes";

const log = getLogger("run-requests");
const createBody = z
  .object({
    projectPath: z.string(),
    message: AgentStartBodySchema.shape.message.unwrap(),
    idempotencyKey: AgentStartBodySchema.shape.idempotencyKey.unwrap(),
    flow: AgentStartBodySchema.shape.flow,
    definition: AgentStartBodySchema.shape.definition,
  })
  .strict();
const answerBody = z.object({ answer: z.enum(["approve", "refuse"]) }).strict();
const unavailable = { code: "INTERNAL_ERROR", error: "The session registry is not available" };
const missing = { code: "REQUEST_NOT_FOUND", error: "No such run request" };

function view(run: AgentRun) {
  const pending = run.status === "awaiting_approval";
  const started = run.status === "started" || run.status === "ended";
  const definition = run.definition as FlowDefinition | null;
  return {
    requestId: run.requestId,
    status: started ? "started" : run.status,
    flow: { name: run.flowName, version: run.flowVersion },
    ...(started && { sessionId: run.sessionId }),
    ...(run.failureCode && { code: run.failureCode, reason: run.failureReason }),
    ...(pending && {
      expiresAt: run.createdAt + REQUEST_TTL_MS,
      projectPath: run.projectPath,
      message: run.firstMessage,
      ...(definition && {
        definition: {
          ...definition,
          steps: definition.steps.map((step) => ({
            ...step,
            kind: step.kind ?? (step.onReject ? "check" : step.options ? "decision" : "agent"),
          })),
        },
      }),
    }),
  };
}

async function read(env: AppEnv["Bindings"]) {
  try {
    return await readJsonBody(env.incoming);
  } catch (err) {
    if (err instanceof BodyTooLargeError) throw err;
    return null;
  }
}

export function createRunRequestsRoutes(
  deps: Pick<ApiDeps, "runRequests" | "wsHub" | "expoPushSender">,
) {
  const app = new Hono<AppEnv>();
  const changed = (requestId: string) =>
    deps.wsHub.broadcast({ type: "run_request_changed", requestId });

  app.get("/", (c) => {
    const runs = deps.runRequests.agentStartDeps()?.agentRuns;
    if (!runs) return c.json(unavailable, 503);
    return c.json({ requests: runs.pendingRequests().map(view) });
  });

  app.get("/:id", (c) => {
    const runs = deps.runRequests.agentStartDeps()?.agentRuns;
    if (!runs) return c.json(unavailable, 503);
    const run = runs.getRequest(c.req.param("id"));
    return run ? c.json(view(run)) : c.json(missing, 404);
  });

  app.post("/", async (c) => {
    if (!deps.runRequests.allowSessionStart(c.env.incoming)) {
      return c.json(
        { error: "Too many session start requests. Please wait before trying again." },
        429,
      );
    }
    const parsed = createBody.safeParse(await read(c.env));
    if (!parsed.success) return c.json({ code: "INVALID_BODY", error: "Invalid run request" }, 400);
    const start = deps.runRequests.agentStartDeps();
    if (!start) return c.json(unavailable, 503);
    const { projectPath, ...body } = parsed.data;
    const runs = start.agentRuns;
    runs.expireRequests();
    const prepared = await prepareAgentSession({ ...body, path: projectPath }, start);
    if ("status" in prepared) return c.json(prepared.body, prepared.status as ContentfulStatusCode);
    const conflict = () => c.json(conflictResult().body, 409);
    if ("existing" in prepared) {
      return prepared.existing.requestId ? c.json(view(prepared.existing)) : conflict();
    }
    const requestId = nanoid();
    const run = {
      ...prepared.run,
      requestId,
      status: "awaiting_approval",
      latestTurnId: null,
      firstMessage: body.message,
      definition: prepared.startOpts.definition ?? null,
    };
    if (!runs.insert(run)) {
      const winner = runs.findByRetryKey(body.idempotencyKey);
      return winner?.requestId && winner.requestHash === run.requestHash
        ? c.json(view(winner))
        : conflict();
    }
    changed(requestId);
    void deps
      .expoPushSender()
      ?.send(
        (locale, _platform, features) => ({
          title: "Threadbase",
          body: runRequestBody(locale),
          data: { kind: "run_request", requestId },
          sound: "default",
          priority: "high",
          threadId: "needs-you",
          ...(features.has(ATTENTION_V1) && { channelId: "needs-you" }),
        }),
        { event: "waitingInput" },
      )
      .catch(() => log.warn("Could not deliver run request notification", { requestId }));
    return c.json(view(run));
  });

  app.post("/:id/answer", async (c) => {
    const principal = c.get("principal");
    if (principal?.kind !== "device" || !principal.deviceId) {
      return c.json({ code: "PAIRED_DEVICE_REQUIRED", error: "A paired device must answer" }, 403);
    }
    const parsed = answerBody.safeParse(await read(c.env));
    if (!parsed.success)
      return c.json({ code: "INVALID_BODY", error: "Choose approve or refuse" }, 400);
    const start = deps.runRequests.agentStartDeps();
    if (!start) return c.json(unavailable, 503);
    const runs = start.agentRuns;
    const id = c.req.param("id");
    const run = runs.getRequest(id);
    if (!run) return c.json(missing, 404);
    if (run.status !== "awaiting_approval") return c.json(view(run));

    let won: boolean;
    if (parsed.data.answer === "refuse") {
      won = runs.answerRequest(id, { status: "refused" });
    } else {
      // Recheck the worker and path. The phone supplies no replacement start fields.
      const prepared = await prepareAgentSession(
        {
          path: run.projectPath,
          message: run.firstMessage,
          ...(run.definition ? { definition: run.definition } : { flow: run.flowName }),
        },
        start,
        run.sessionId,
      );
      if ("status" in prepared) {
        won = runs.answerRequest(id, {
          status: "failed_to_start",
          code: String(prepared.body.code),
          reason: String(prepared.body.error),
        });
      } else if (
        "existing" in prepared ||
        prepared.run.requestHash !== run.requestHash ||
        !prepared.run.latestTurnId
      ) {
        won = runs.answerRequest(id, {
          status: "failed_to_start",
          code: "INVALID_BODY",
          reason: "The approved start has changed",
        });
      } else {
        won = runs.answerRequest(id, { status: "started", turnId: prepared.run.latestTurnId });
        if (won) {
          const result = await launchAgentSession(prepared, start);
          if (result.status !== 200)
            runs.startFailed(id, String(result.body.code), String(result.body.error));
          else deps.runRequests.announceSessionStart(c.env.incoming);
        }
      }
    }
    if (won) changed(id);
    const current = runs.getRequest(id);
    return current ? c.json(view(current)) : c.json(missing, 404);
  });
  return app;
}
