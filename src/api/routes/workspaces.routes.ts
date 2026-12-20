import { type Context, Hono } from "hono";
import type { z } from "zod";
import {
  ConfirmedOperationSchema,
  CreateWorkspaceSchema,
  LaunchPaneSchema,
  ListWorkspacesQuerySchema,
  RestartPaneSchema,
} from "../../schemas/workspace.schema";
import { readWorkspacesConfig } from "../../workspaces/config";
import { WorkspacesRepository } from "../../workspaces/repository";
import { type Result, WorkspaceService, type WorkspaceServiceDeps } from "../../workspaces/service";
import type { AppEnv } from "../app";
import type { ApiDeps } from "../types/api-deps";

export type WorkspaceRouteDeps = Pick<
  ApiDeps,
  "featureFlagsConfig" | "runtimeStore" | "browseRoot"
> &
  Partial<Pick<ApiDeps, "workspaceService" | "browseUnrestricted">>;

/** Builds the service over runtime.db; shared by the routes and the boot reconcile. */
export function buildWorkspaceService(
  deps: Pick<ApiDeps, "runtimeStore" | "browseRoot"> &
    Partial<Pick<ApiDeps, "browseUnrestricted">> &
    Partial<Pick<WorkspaceServiceDeps, "claudeFlags" | "agentDefaults" | "conversationGuard">>,
): WorkspaceService {
  let repo: WorkspacesRepository | null = null;
  return new WorkspaceService({
    claudeFlags: deps.claudeFlags,
    agentDefaults: deps.agentDefaults,
    conversationGuard: deps.conversationGuard,
    config: () => readWorkspacesConfig(),
    repo: () => {
      const store = deps.runtimeStore();
      if (!store) return null;
      repo ??= new WorkspacesRepository(store.getDatabase());
      return repo;
    },
    browseRoot: deps.browseRoot,
    unrestrictedBrowse: deps.browseUnrestricted,
  });
}

async function parseBody<S extends z.ZodTypeAny>(
  c: Context<AppEnv>,
  schema: S,
): Promise<z.infer<S> | null> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return null;
  }
  const parsed = schema.safeParse(body);
  return parsed.success ? parsed.data : null;
}

/**
 * `/api/workspaces` — tmux Workspaces: create, list, get (phase 1), and the
 * process lifecycle (phase 2): launch, screen, restart, close and stop.
 * With the `tmuxWorkspaces` flag off every route answers 404, exactly as a
 * server without the feature would. There is deliberately no route that
 * takes a tmux target, socket or command.
 */
export const createWorkspaceRoutes = (deps: WorkspaceRouteDeps) => {
  const app = new Hono<AppEnv>();
  let service: WorkspaceService | null = null;
  const getService = () => {
    service ??= deps.workspaceService?.() ?? buildWorkspaceService(deps);
    return service;
  };
  const enabled = () => deps.featureFlagsConfig().values.tmuxWorkspaces === true;
  const disabled = { error: "Not found", code: "WORKSPACES_DISABLED" } as const;
  const noStore = { "Cache-Control": "no-store" } as const;

  const respond = <T>(c: Context<AppEnv>, r: Result<T>) =>
    r.ok
      ? c.json(r.body as object, r.status as 200 | 201, noStore)
      : c.json(
          {
            error: r.code,
            code: r.code,
            ...(r.reason && { reason: r.reason }),
            ...(r.revision !== undefined && { revision: r.revision }),
          },
          r.status as 400 | 403 | 404 | 409 | 503,
          noStore,
        );
  const invalid = (c: Context<AppEnv>) =>
    c.json({ error: "INVALID_REQUEST", code: "INVALID_REQUEST" }, 400, noStore);

  app.get("/", async (c) => {
    if (!enabled()) return c.json(disabled, 404);
    const q = ListWorkspacesQuerySchema.safeParse(c.req.query());
    if (!q.success) return c.json({ error: "INVALID_REQUEST", code: "INVALID_REQUEST" }, 400);
    return respond(c, await getService().list(c.get("principal"), q.data));
  });

  app.post("/", async (c) => {
    if (!enabled()) return c.json(disabled, 404);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "INVALID_REQUEST", code: "INVALID_REQUEST" }, 400);
    }
    const parsed = CreateWorkspaceSchema.safeParse(body);
    if (!parsed.success) return c.json({ error: "INVALID_REQUEST", code: "INVALID_REQUEST" }, 400);
    return respond(c, await getService().create(c.get("principal"), parsed.data));
  });

  app.get("/:id", async (c) => {
    if (!enabled()) return c.json(disabled, 404);
    return respond(c, await getService().get(c.get("principal"), c.req.param("id")));
  });

  app.post("/:id/panes", async (c) => {
    if (!enabled()) return c.json(disabled, 404);
    const body = await parseBody(c, LaunchPaneSchema);
    if (!body) return invalid(c);
    return respond(c, await getService().launch(c.get("principal"), c.req.param("id"), body));
  });

  app.get("/:id/panes/:paneId/screen", async (c) => {
    if (!enabled()) return c.json(disabled, 404);
    return respond(
      c,
      await getService().screen(c.get("principal"), c.req.param("id"), c.req.param("paneId")),
    );
  });

  app.post("/:id/panes/:paneId/restart", async (c) => {
    if (!enabled()) return c.json(disabled, 404);
    const body = await parseBody(c, RestartPaneSchema);
    if (!body) return invalid(c);
    return respond(
      c,
      await getService().restart(
        c.get("principal"),
        c.req.param("id"),
        c.req.param("paneId"),
        body,
      ),
    );
  });

  app.post("/:id/panes/:paneId/close-preview", async (c) => {
    if (!enabled()) return c.json(disabled, 404);
    return respond(
      c,
      await getService().closePreview(c.get("principal"), c.req.param("id"), c.req.param("paneId")),
    );
  });

  app.post("/:id/panes/:paneId/close", async (c) => {
    if (!enabled()) return c.json(disabled, 404);
    const body = await parseBody(c, ConfirmedOperationSchema);
    if (!body) return invalid(c);
    return respond(
      c,
      await getService().close(c.get("principal"), c.req.param("id"), c.req.param("paneId"), body),
    );
  });

  app.post("/:id/stop-preview", async (c) => {
    if (!enabled()) return c.json(disabled, 404);
    return respond(c, await getService().stopPreview(c.get("principal"), c.req.param("id")));
  });

  app.post("/:id/stop", async (c) => {
    if (!enabled()) return c.json(disabled, 404);
    const body = await parseBody(c, ConfirmedOperationSchema);
    if (!body) return invalid(c);
    return respond(c, await getService().stop(c.get("principal"), c.req.param("id"), body));
  });

  return app;
};
