import type { Context, Hono } from "hono";
import type { z } from "zod";
import { readExternalControlConfig } from "../../services/external-control/config";
import {
  ConnectBodySchema,
  InputBodySchema,
  LeaseBodySchema,
} from "../../services/external-control/input-policy";
import { ExternalControlReceiptsRepository } from "../../services/external-control/receipts";
import { ExternalControlGrantsRepository } from "../../services/external-control/repository";
import { ExternalControlService, type Failure } from "../../services/external-control/service";
import type { AppEnv } from "../app";
import { createRateLimiter } from "../rate-limit";
import type { ApiDeps } from "../types/api-deps";

type Deps = Pick<ApiDeps, "featureFlagsConfig" | "sessionStore" | "runtimeStore"> & {
  /** Tests and the server inject one; otherwise one is built over runtime.db. */
  externalControlService?: ExternalControlService;
};

/** Typing is bursty on a phone keyboard, but a pane does not need more than this. */
const INPUT_LIMIT = 30;
const INPUT_WINDOW_MS = 10_000;
/** The largest valid input body is a 4 KiB text plus a few ids. */
const MAX_BODY_BYTES = 16 * 1024;

/**
 * The service the server and the session projection share. Built here when no
 * one injected it, over the runtime store, so phase 1 callers keep working.
 */
export function createExternalControlService(
  deps: Pick<ApiDeps, "sessionStore" | "runtimeStore">,
): ExternalControlService {
  let grants: ExternalControlGrantsRepository | null = null;
  let receipts: ExternalControlReceiptsRepository | null = null;
  const limiter = createRateLimiter({ limit: INPUT_LIMIT, windowMs: INPUT_WINDOW_MS });
  return new ExternalControlService({
    config: () => readExternalControlConfig(),
    sessionStore: deps.sessionStore,
    grants: () => {
      const store = deps.runtimeStore();
      if (!store) return null;
      grants ??= new ExternalControlGrantsRepository(store.getDatabase());
      return grants;
    },
    receipts: () => {
      const store = deps.runtimeStore();
      if (!store) return null;
      if (!receipts) {
        receipts = new ExternalControlReceiptsRepository(store.getDatabase());
        // Whatever was mid-dispatch when the last process died stays unknown.
        receipts.markOrphanedUnknown();
        receipts.prune();
      }
      return receipts;
    },
    rateLimit: limiter,
  });
}

/**
 * `/api/sessions/:id/external-control`, the read-only half of Connect live.
 * A namespace of its own so nothing here can reach the managed-PTY input path.
 * With the `externalControl` flag off every route answers 404, exactly as a
 * server without the feature would.
 */
export function mountExternalControlRoutes(app: Hono<AppEnv>, deps: Deps): void {
  let service = deps.externalControlService ?? null;
  const getService = () => {
    service ??= createExternalControlService(deps);
    return service;
  };
  const enabled = () => deps.featureFlagsConfig().values.externalControl === true;
  const disabled = { error: "Not found", code: "EXTERNAL_CONTROL_DISABLED" } as const;
  const noStore = { "Cache-Control": "no-store" } as const;

  app.get("/:id/external-control", async (c) => {
    if (!enabled()) return c.json(disabled, 404);
    const status = await getService().status(c.req.param("id"), c.get("principal"));
    return c.json(status, 200, noStore);
  });

  app.get("/:id/external-control/screen", async (c) => {
    if (!enabled()) return c.json(disabled, 404);
    const result = await getService().screen(c.req.param("id"), c.get("principal"));
    if (!result.ok) {
      return c.json(
        { error: result.code, code: result.code, ...(result.reason && { reason: result.reason }) },
        result.status as 403 | 409 | 503,
        noStore,
      );
    }
    return c.json({ bindingId: result.bindingId, ...result.screen }, 200, noStore);
  });

  const failure = (c: Context<AppEnv>, f: Failure) =>
    c.json(
      { error: f.code, code: f.code, ...(f.reason && { reason: f.reason }), ...f.extra },
      f.status,
      noStore,
    );

  async function body<S extends z.ZodType>(
    c: Context<AppEnv>,
    schema: S,
  ): Promise<{ ok: true; value: z.infer<S> } | Failure> {
    const length = Number(c.req.header("content-length") ?? "0");
    if (length > MAX_BODY_BYTES) return { ok: false, status: 400, code: "INVALID_REQUEST" };
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      return { ok: false, status: 400, code: "INVALID_REQUEST" };
    }
    const parsed = schema.safeParse(raw);
    // Zod's issues can quote the input; the text must never come back in an error.
    if (!parsed.success) return { ok: false, status: 400, code: "INVALID_REQUEST" };
    return { ok: true, value: parsed.data };
  }

  app.post("/:id/external-control/connect", async (c) => {
    if (!enabled()) return c.json(disabled, 404);
    const b = await body(c, ConnectBodySchema);
    if (!b.ok) return failure(c, b);
    const result = await getService().connect(c.req.param("id"), c.get("principal"), b.value);
    if (!result.ok) return failure(c, result);
    const { ok: _ok, ...rest } = result;
    return c.json(rest, 200, noStore);
  });

  app.post("/:id/external-control/renew", async (c) => {
    if (!enabled()) return c.json(disabled, 404);
    const b = await body(c, LeaseBodySchema);
    if (!b.ok) return failure(c, b);
    const result = await getService().renew(c.req.param("id"), c.get("principal"), b.value);
    if (!result.ok) return failure(c, result);
    const { ok: _ok, ...rest } = result;
    return c.json(rest, 200, noStore);
  });

  app.post("/:id/external-control/input", async (c) => {
    if (!enabled()) return c.json(disabled, 404);
    const b = await body(c, InputBodySchema);
    if (!b.ok) return failure(c, b);
    const result = await getService().input(c.req.param("id"), c.get("principal"), b.value);
    if (!result.ok) return failure(c, result);
    const { ok: _ok, ...rest } = result;
    return c.json(rest, 200, noStore);
  });

  // Releases the lease only. It never stops, detaches or resizes anything.
  app.post("/:id/external-control/disconnect", async (c) => {
    if (!enabled()) return c.json(disabled, 404);
    const b = await body(c, LeaseBodySchema);
    if (!b.ok) return failure(c, b);
    const result = getService().disconnect(c.get("principal"), b.value);
    if (!result.ok) return failure(c, result);
    return c.json({ released: result.released }, 200, noStore);
  });
}
