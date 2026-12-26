import { Hono } from "hono";
import { AgentErrorCode, agentErrorResponse } from "../../agent/errors";
import type { AppEnv } from "../app";
import type { ApiDeps } from "../types/api-deps";

/**
 * The worker's flows and roles. Each call asks a worker, so a success is also
 * the proof `/api/info` reports as `flows: true` (KTD15).
 */
export const createFlowsRoutes = (deps: Pick<ApiDeps, "flowCatalogue">) => {
  const app = new Hono<AppEnv>();

  app.get("/", async (c) => {
    if (!deps.flowCatalogue) {
      return c.json(
        agentErrorResponse(
          AgentErrorCode.MULTI_AGENT_DISABLED,
          "Multi-agent runs are not enabled on this streamer",
        ),
        400,
      );
    }
    try {
      return c.json(await deps.flowCatalogue.read());
    } catch {
      return c.json(
        agentErrorResponse(AgentErrorCode.FLOWS_UNAVAILABLE, "No worker that runs flows answered"),
        503,
      );
    }
  });

  return app;
};
