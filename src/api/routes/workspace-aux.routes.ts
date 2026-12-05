import { type Context, Hono } from "hono";
import type { Result, WorkspaceService } from "../../workspaces/service";
import type { AppEnv } from "../app";
import { buildWorkspaceService, type WorkspaceRouteDeps } from "./workspaces.routes";

/**
 * `/api/workspace-profiles` and `/api/workspace-operations/:operationId`.
 * Separate prefixes as the spec names them; both share the workspace
 * service and its grant check.
 */
export const createWorkspaceAuxRoutes = (deps: WorkspaceRouteDeps) => {
  const app = new Hono<AppEnv>();
  let service: WorkspaceService | null = null;
  const getService = () => {
    service ??= deps.workspaceService?.() ?? buildWorkspaceService(deps);
    return service;
  };
  const enabled = () => deps.featureFlagsConfig().values.tmuxWorkspaces === true;
  const noStore = { "Cache-Control": "no-store" } as const;
  const send = <T>(c: Context<AppEnv>, r: Result<T>) =>
    r.ok
      ? c.json(r.body as object, 200, noStore)
      : c.json({ error: r.code, code: r.code }, r.status as 403 | 404 | 503, noStore);

  app.get("/api/workspace-profiles", (c) => {
    if (!enabled()) return c.json({ error: "Not found", code: "WORKSPACES_DISABLED" }, 404);
    return send(c, getService().profiles(c.get("principal")));
  });
  app.get("/api/workspace-operations/:operationId", (c) => {
    if (!enabled()) return c.json({ error: "Not found", code: "WORKSPACES_DISABLED" }, 404);
    return send(c, getService().operation(c.get("principal"), c.req.param("operationId")));
  });
  return app;
};
