import { createMiscRoutes } from "../src/api/routes/misc.routes";
import { resolveFeatureFlags } from "../src/feature-flags";
import type { LiveSessionManager } from "../src/live-session-manager";
import type { SessionStore } from "../src/session-store";

// scripts/deploy.sh reads this field to decide whether live sessions block a
// redeploy, so it must follow the attach, not the ptyHost flag.
describe("GET /api/info ptyHost", () => {
  const info = async (ptyManager?: LiveSessionManager) => {
    const flags = resolveFeatureFlags({ env: {} });
    const app = createMiscRoutes({
      publicUrl: null,
      sessionStore: { list: () => [] } as unknown as SessionStore,
      ptyAttachedIds: () => new Set(),
      rotateApiKey: () => ({ newKey: "x", persisted: false }),
      localNoAuth: true,
      pushRepo: () => null,
      liveActivityPushEnabled: () => false,
      expoPushEnabled: () => false,
      featureFlagsConfig: () => ({ registry: [], values: flags.values, sources: flags.sources }),
      ptyManager,
    });
    const res = await app.request("/api/info");
    expect(res.status).toBe(200);
    return ((await res.json()) as { ptyHost: boolean }).ptyHost;
  };
  const manager = (remote: boolean) =>
    ({ isRemote: () => remote }) as unknown as LiveSessionManager;

  it("is true when the PTYs live in the pty-host", async () => {
    expect(await info(manager(true))).toBe(true);
  });

  it("is false when the run uses in-process PTYs", async () => {
    expect(await info(manager(false))).toBe(false);
  });
});
