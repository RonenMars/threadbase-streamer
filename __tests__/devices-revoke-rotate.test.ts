import { mkdtempSync, rmSync } from "fs";
import { Hono } from "hono";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppEnv } from "../src/api/app";
import { createDeviceRoutes } from "../src/api/routes/devices.routes";
import { DevicesRepository } from "../src/db/repositories/devices.repository";
import { RuntimeStore } from "../src/db/runtime-store";
import { legacyPrincipal, type Principal } from "../src/services/security/capabilities";

/**
 * Revoking a device can rotate the shared API key in the same call (#1319).
 *
 * A device paired without E2EE received the shared key, and revoking its row
 * does not take that key back: it authenticates as the legacy principal, which
 * no device row governs. Rotating is the only thing that locks it out, so the
 * revoke a user is already making offers it, behind `?rotateApiKey=1`.
 */

let dir: string;
let store: RuntimeStore;
let devices: DevicesRepository;
let rotateApiKey: ReturnType<typeof vi.fn>;

const devicePrincipal: Principal = { kind: "device", deviceId: "caller", capabilities: ["admin"] };

const makeApp = (
  opts: { principal?: Principal; localNoAuth?: boolean; persisted?: boolean } = {},
) => {
  rotateApiKey = vi.fn(() => ({ newKey: "tb_new", persisted: opts.persisted ?? true }));
  const app = new Hono<AppEnv>();
  app.use(async (c, next) => {
    c.set("principal", opts.principal ?? devicePrincipal);
    await next();
  });
  app.route(
    "/api/devices",
    createDeviceRoutes({
      devicesRepo: () => devices,
      pushRepo: () => null,
      wsHub: { closeDevice: () => 0 },
      rotateApiKey,
      localNoAuth: opts.localNoAuth ?? false,
    } as never),
  );
  return app;
};

const revoke = (app: Hono<AppEnv>, id: string, query = "") =>
  app.request(`/api/devices/${id}/revoke${query}`, { method: "POST" });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tb-revoke-rotate-"));
  store = RuntimeStore.open(join(dir, "runtime.db"));
  devices = new DevicesRepository(store.getDatabase());
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const pair = () => devices.register({ publicKey: "pk-a", name: "Old phone" }).deviceId;

describe("POST /api/devices/:id/revoke?rotateApiKey=1", () => {
  it("revokes the device and rotates the shared key", async () => {
    const id = pair();
    const res = await revoke(makeApp(), id, "?rotateApiKey=1");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      alreadyRevoked: false,
      apiKeyRotated: true,
      persisted: true,
    });
    expect(rotateApiKey).toHaveBeenCalledTimes(1);
    expect(devices.get(id)?.revoked_at).not.toBeNull();
  });

  // The point of #1319: the key must not go straight back to a phone.
  it("does not return the new key to a device caller", async () => {
    const res = await revoke(makeApp(), pair(), "?rotateApiKey=1");
    expect(JSON.stringify(await res.json())).not.toContain("tb_new");
  });

  // A caller holding the shared key would otherwise lock itself out.
  it("returns the new key to a caller that authenticated with the shared key", async () => {
    const res = await revoke(makeApp({ principal: legacyPrincipal() }), pair(), "?rotateApiKey=1");
    expect(((await res.json()) as { apiKey?: string }).apiKey).toBe("tb_new");
  });

  it("warns when the rotation will not survive a restart", async () => {
    const res = await revoke(makeApp({ persisted: false }), pair(), "?rotateApiKey=1");
    const body = (await res.json()) as { persisted: boolean; warning?: string };
    expect(body.persisted).toBe(false);
    expect(body.warning).toMatch(/--api-key/);
  });

  it("still rotates when the device was already revoked", async () => {
    const id = pair();
    devices.revoke(id);
    const res = await revoke(makeApp(), id, "?rotateApiKey=1");
    expect(await res.json()).toMatchObject({ ok: true, alreadyRevoked: true, apiKeyRotated: true });
    expect(rotateApiKey).toHaveBeenCalledTimes(1);
  });

  // Same guard as /api/auth/rotate, and checked before anything changes.
  it("refuses while localNoAuth is on, and leaves the device active", async () => {
    const id = pair();
    const res = await revoke(makeApp({ localNoAuth: true }), id, "?rotateApiKey=1");
    expect(res.status).toBe(403);
    expect(rotateApiKey).not.toHaveBeenCalled();
    expect(devices.get(id)?.revoked_at).toBeNull();
  });

  it("does not rotate for an unknown device", async () => {
    const res = await revoke(makeApp(), "missing", "?rotateApiKey=1");
    expect(res.status).toBe(404);
    expect(rotateApiKey).not.toHaveBeenCalled();
  });
});

describe("POST /api/devices/:id/revoke without the flag", () => {
  it("revokes without rotating, and the reply is unchanged", async () => {
    const res = await revoke(makeApp(), pair());
    expect(await res.json()).toEqual({ ok: true, alreadyRevoked: false });
    expect(rotateApiKey).not.toHaveBeenCalled();
  });
});
