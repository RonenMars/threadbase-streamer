import Database from "better-sqlite3";
import { Hono } from "hono";
import { runExternalControlGrant } from "../cli/externalControl";
import type { AppEnv } from "../src/api/app";
import { mountExternalControlRoutes } from "../src/api/routes/external-control.routes";
import { createSessionRoutes } from "../src/api/routes/sessions.routes";
import type { ApiDeps } from "../src/api/types/api-deps";
import { resolveMigrationsDir, runSqliteMigrations } from "../src/db/sqlite-migrate";
import {
  ALLOWED_KEYS,
  actionArgs,
  InputBodySchema,
  requestHash,
} from "../src/services/external-control/input-policy";
import { LEASE_TTL_MS, LeaseTable } from "../src/services/external-control/leases";
import { ExternalControlReceiptsRepository } from "../src/services/external-control/receipts";
import {
  ExternalControlGrantsRepository,
  type ExternalControlScope,
} from "../src/services/external-control/repository";
import { type ResolverDeps, resolveBinding } from "../src/services/external-control/resolver";
import { ExternalControlService } from "../src/services/external-control/service";
import { type Principal, requiredCapability } from "../src/services/security/capabilities";
import { TmuxError } from "../src/tmux/client";
import type { ProcRow } from "../src/tmux/process-table";
import type { DiscoveredProcess } from "../src/types";

/**
 * Connect live phase 2: grants with an input scope, writer leases, typed
 * actions, durable receipts and the session projection. tmux is faked here;
 * __tests__/external-control-input-tmux.test.ts drives a real server.
 */

const SID = "11111111-2222-4333-8444-555555555555";

vi.mock("../src/tmux/server-registry", async (orig) => {
  const real = await orig<typeof import("../src/tmux/server-registry")>();
  return {
    ...real,
    checkSocket: () => ({ ok: true, realPath: "/tmp/tmux-1/default", devIno: "1:2" }),
  };
});

function proc(over: Partial<DiscoveredProcess> = {}): DiscoveredProcess {
  return {
    pid: 500,
    provider: "claude-code",
    projectPath: "/w",
    projectName: "w",
    branch: "",
    conversationId: SID,
    startedAt: new Date(0),
    ...over,
  };
}

const row = (pid: number, ppid: number, pgid: number, tpgid: number, tty: string): ProcRow => ({
  pid,
  ppid,
  pgid,
  tpgid,
  tty,
});

const table = () =>
  new Map(
    [row(400, 1, 400, 500, "pts/7"), row(500, 400, 500, 500, "pts/7")].map((r) => [r.pid, r]),
  );

/** A fake tmux: one server, one pane, a screen the test can change, and a record of sends. */
class FakeTmux {
  sends: string[][] = [];
  screen = "agent ready\n> ";
  inMode = false;
  sendError: Error | null = null;
  exec = async (_sock: string, args: string[]): Promise<string> => {
    if (args[0] === "display-message" && args.includes("#{pid}|#{start_time}")) return "77|1700\n";
    if (args[0] === "display-message") return "80|24|2|1\n";
    if (args[0] === "list-panes") return `%3|400|/dev/pts/7|0|${this.inMode ? 1 : 0}\n`;
    if (args[0] === "capture-pane") return `${this.screen}\n`;
    if (args[0] === "send-keys") {
      if (this.sendError) throw this.sendError;
      this.sends.push(args);
      return "";
    }
    throw new Error(`unexpected ${args[0]}`);
  };
}

describe("input policy", () => {
  it("types text as hex bytes and presses keys by fixed name", () => {
    expect(actionArgs("%3", { type: "text", text: "a;" })).toEqual([
      "send-keys",
      "-H",
      "-t",
      "%3",
      "61",
      "3b",
    ]);
    expect(actionArgs("%3", { type: "key", key: "enter" })).toEqual([
      "send-keys",
      "-t",
      "%3",
      "Enter",
    ]);
    expect(actionArgs("%3", { type: "key", key: "interrupt" })).toEqual([
      "send-keys",
      "-t",
      "%3",
      "C-c",
    ]);
    expect(Object.values(ALLOWED_KEYS).every((k) => /^[A-Za-z-]+$/.test(k))).toBe(true);
  });

  const valid = {
    bindingId: "ext_0123456789abcdef",
    leaseId: "lease_abc",
    operationId: "op_12345678",
    expectedRevision: 0,
    screenRevision: "sc_0123456789abcdef",
    action: { type: "text", text: "Review the diff" },
  };

  it("accepts only text without newlines and allowlisted keys", () => {
    expect(InputBodySchema.safeParse(valid).success).toBe(true);
    const bad = (action: unknown) => InputBodySchema.safeParse({ ...valid, action }).success;
    expect(bad({ type: "text", text: "go\n" })).toBe(false);
    expect(bad({ type: "text", text: "go\r" })).toBe(false);
    expect(bad({ type: "text", text: "\u001b[A" })).toBe(false);
    expect(bad({ type: "text", text: "" })).toBe(false);
    expect(bad({ type: "key", key: "Enter" })).toBe(false);
    expect(bad({ type: "key", key: "C-d" })).toBe(false);
    expect(bad({ type: "keys", keys: ["Enter"] })).toBe(false);
    expect(bad({ type: "raw", data: "\r" })).toBe(false);
    expect(InputBodySchema.safeParse({ ...valid, operationId: undefined }).success).toBe(false);
    expect(InputBodySchema.safeParse({ ...valid, bindingId: "%3" }).success).toBe(false);
  });

  it("hashes everything that decides the effect", () => {
    const body = InputBodySchema.parse(valid);
    const other = InputBodySchema.parse({ ...valid, action: { type: "text", text: "x" } });
    expect(requestHash(body)).toBe(requestHash(InputBodySchema.parse(valid)));
    expect(requestHash(body)).not.toBe(requestHash(other));
  });
});

describe("leases", () => {
  let now = 1_000;
  const leases = () => new LeaseTable(() => now);
  const b = { bindingId: "ext_a", sessionId: SID };

  it("gives one writer per binding and refuses another device", () => {
    const t = leases();
    const a = t.acquire({ ...b, deviceId: "d1" });
    expect(a.ok).toBe(true);
    expect(t.acquire({ ...b, deviceId: "d2" })).toEqual({ ok: false, code: "CONTROL_LEASE_HELD" });
  });

  it("fences the old lease when the same device connects again", () => {
    const t = leases();
    const first = t.acquire({ ...b, deviceId: "d1" });
    const second = t.acquire({ ...b, deviceId: "d1" });
    if (!first.ok || !second.ok) throw new Error("no lease");
    expect(t.check("ext_a", "d1", first.lease.leaseId)).toBeNull();
    expect(t.check("ext_a", "d1", second.lease.leaseId)).not.toBeNull();
  });

  it("expires after the TTL unless renewed, and only its holder can renew", () => {
    const t = leases();
    const a = t.acquire({ ...b, deviceId: "d1" });
    if (!a.ok) throw new Error("no lease");
    now += LEASE_TTL_MS - 1;
    expect(t.renew("ext_a", "d2", a.lease.leaseId)).toEqual({
      ok: false,
      code: "CONTROL_LEASE_HELD",
    });
    expect(t.renew("ext_a", "d1", a.lease.leaseId).ok).toBe(true);
    now += LEASE_TTL_MS - 1;
    expect(t.check("ext_a", "d1", a.lease.leaseId)).not.toBeNull();
    now += 2;
    expect(t.check("ext_a", "d1", a.lease.leaseId)).toBeNull();
    expect(t.acquire({ ...b, deviceId: "d2" }).ok).toBe(true);
  });

  it("releases idempotently and drops leases of a binding that changed", () => {
    const t = leases();
    const a = t.acquire({ ...b, deviceId: "d1" });
    if (!a.ok) throw new Error("no lease");
    expect(t.release("ext_a", "d2", a.lease.leaseId)).toBe(false);
    expect(t.heldFor(SID)).not.toBeNull();
    t.dropStale(SID, "ext_new");
    expect(t.heldFor(SID)).toBeNull();
    expect(t.release("ext_a", "d1", a.lease.leaseId)).toBe(false);
  });
});

describe("receipts repository", () => {
  let db: Database.Database;
  let repo: ExternalControlReceiptsRepository;
  const key = { deviceId: "d1", bindingId: "ext_a", operationId: "op_1" };
  const insert = (state: "pending" | "rejected" = "pending") =>
    repo.insert({ ...key, sessionId: SID, requestHash: "h", actionType: "text", state }, 10);

  beforeEach(() => {
    db = new Database(":memory:");
    runSqliteMigrations(db, resolveMigrationsDir("runtime-migrations"));
    repo = new ExternalControlReceiptsRepository(db);
  });
  afterEach(() => db.close());

  it("inserts once per device, binding and operation", () => {
    expect(insert()).toBe(true);
    expect(insert()).toBe(false);
    expect(
      repo.insert(
        {
          ...key,
          deviceId: "d2",
          sessionId: SID,
          requestHash: "h",
          actionType: "text",
          state: "pending",
        },
        10,
      ),
    ).toBe(true);
  });

  it("settles only out of pending, and never stores text", () => {
    insert();
    expect(repo.settle(key, { state: "accepted", revision: 1 }, 20)).toBe(true);
    expect(repo.settle(key, { state: "unknown" }, 30)).toBe(false);
    expect(repo.get("d1", "ext_a", "op_1", 40)).toMatchObject({ state: "accepted", revision: 1 });
    const cols = (
      db.prepare("PRAGMA table_info(external_control_receipts)").all() as {
        name: string;
      }[]
    ).map((c) => c.name);
    expect(cols.some((c) => /text|payload|body/.test(c))).toBe(false);
  });

  it("turns a pending receipt left by a dead process into unknown", () => {
    insert();
    expect(repo.markOrphanedUnknown(50)).toBe(1);
    expect(repo.get("d1", "ext_a", "op_1", 60)?.state).toBe("unknown");
  });
});

describe("connect, input and disconnect", () => {
  let db: Database.Database;
  let grants: ExternalControlGrantsRepository;
  let receipts: ExternalControlReceiptsRepository;
  let tmux: FakeTmux;
  let flag: boolean;
  let principal: Principal | undefined;
  let resolver: ResolverDeps;
  let service: ExternalControlService;
  let allow: boolean;

  const device = (id = "dev1"): Principal => ({
    kind: "device",
    deviceId: id,
    capabilities: ["session:control"],
  });

  function makeResolver(over: Partial<ResolverDeps> = {}): ResolverDeps {
    return {
      exec: tmux.exec,
      sockets: [],
      bootId: async () => "boot",
      processTable: async () => table(),
      startToken: async () => "linux:123",
      currentConversation: async () => SID,
      otherAgentPids: () => [],
      ...over,
    };
  }

  function app() {
    const a = new Hono<AppEnv>();
    a.use("*", async (c, next) => {
      if (principal) c.set("principal", principal);
      await next();
    });
    mountExternalControlRoutes(a, {
      featureFlagsConfig: () => ({ values: { externalControl: flag } }) as never,
      sessionStore: {} as never,
      runtimeStore: () => null,
      externalControlService: service,
    });
    return a;
  }

  const post = (path: string, body: unknown) =>
    app().request(`/${SID}/external-control/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  async function grant(scopes: ExternalControlScope[] = ["screen", "input"], deviceId = "dev1") {
    const r = await resolveBinding(proc(), SID, resolver);
    if (!r.ok) throw new Error("unbound");
    grants.create({
      deviceId,
      sessionId: SID,
      bindingFingerprint: r.binding.fingerprint,
      scopes,
      ttlMs: 60_000,
    });
    return r.binding.bindingId;
  }

  async function screenRevision(): Promise<string> {
    const res = await app().request(`/${SID}/external-control/screen`);
    return (await res.json()).screenRevision;
  }

  async function connected() {
    const bindingId = await grant();
    const res = await post("connect", { bindingId });
    expect(res.status).toBe(200);
    const lease = await res.json();
    return { bindingId, leaseId: lease.leaseId as string };
  }

  let opSeq = 0;
  async function send(
    ids: { bindingId: string; leaseId: string },
    action: unknown,
    over: Record<string, unknown> = {},
  ) {
    return post("input", {
      ...ids,
      operationId: `op_${String(++opSeq).padStart(8, "0")}`,
      expectedRevision: 0,
      screenRevision: await screenRevision(),
      action,
      ...over,
    });
  }

  beforeEach(() => {
    db = new Database(":memory:");
    runSqliteMigrations(db, resolveMigrationsDir("runtime-migrations"));
    grants = new ExternalControlGrantsRepository(db);
    receipts = new ExternalControlReceiptsRepository(db);
    tmux = new FakeTmux();
    flag = true;
    allow = true;
    principal = device();
    resolver = makeResolver();
    service = new ExternalControlService({
      config: () => ({ enabled: true, tmuxPath: "/bin/tmux", sockets: [] }),
      sessionStore: {
        externalFor: (id: string) => (id === SID ? proc() : null),
        externalProcesses: () => [proc()],
      },
      grants: () => grants,
      receipts: () => receipts,
      rateLimit: () => allow,
      resolverDeps: () => resolver,
      versionCheck: async () => true,
    });
  });
  afterEach(() => db.close());

  it("answers 404 on every new route while the flag is off", async () => {
    flag = false;
    for (const path of ["connect", "renew", "input", "disconnect"]) {
      const res = await post(path, {});
      expect(res.status).toBe(404);
      expect((await res.json()).code).toBe("EXTERNAL_CONTROL_DISABLED");
    }
  });

  it("classifies every new route as session:control", () => {
    for (const p of ["connect", "renew", "input", "disconnect"]) {
      expect(requiredCapability(`/api/sessions/${SID}/external-control/${p}`, "POST")).toBe(
        "session:control",
      );
    }
  });

  it("advertises input and the lease only to a device whose grant has the input scope", async () => {
    await grant(["screen"]);
    const viewOnly = await (await app().request(`/${SID}/external-control`)).json();
    expect(viewOnly).toMatchObject({
      available: true,
      capabilities: { screen: true, input: false },
    });
    expect(viewOnly.keys).toBeUndefined();

    await grant(["screen", "input"]);
    const full = await (await app().request(`/${SID}/external-control`)).json();
    expect(full).toMatchObject({
      capabilities: { screen: true, input: true },
      bindingRevision: 0,
      lease: { state: "none" },
    });
    expect(full.keys).toContain("enter");
  });

  it("refuses connect without the input scope, and for the shared key", async () => {
    const bindingId = await grant(["screen"]);
    const res = await post("connect", { bindingId });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      code: "CONTROL_NOT_GRANTED",
      reason: "INPUT_NOT_GRANTED",
    });
    await grant(["screen", "input"]);
    principal = { kind: "legacy", capabilities: ["session:control"] };
    const legacy = await post("connect", { bindingId });
    expect(legacy.status).toBe(403);
    expect((await legacy.json()).reason).toBe("DEVICE_CREDENTIAL_REQUIRED");
  });

  it("refuses connect to a binding the client no longer sees", async () => {
    await grant();
    const res = await post("connect", { bindingId: "ext_0000000000000000" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: "EXTERNAL_BINDING_STALE",
      reason: "BINDING_CHANGED",
    });
  });

  it("gives one device the lease and tells the other it is held", async () => {
    const { bindingId } = await connected();
    await grant(["screen", "input"], "dev2");
    principal = device("dev2");
    const res = await post("connect", { bindingId });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("CONTROL_LEASE_HELD");
    const status = await (await app().request(`/${SID}/external-control`)).json();
    expect(status.lease.state).toBe("held_by_other");
  });

  it("types text without Enter, then presses Enter as its own action", async () => {
    const ids = await connected();
    const typed = await send(ids, { type: "text", text: "run tests; then stop" });
    expect(typed.status).toBe(200);
    expect(await typed.json()).toMatchObject({ status: "accepted", revision: 1 });
    expect(tmux.sends).toHaveLength(1);
    expect(tmux.sends[0].slice(0, 4)).toEqual(["send-keys", "-H", "-t", "%3"]);
    expect(Buffer.from(tmux.sends[0].slice(4).join(""), "hex").toString()).toBe(
      "run tests; then stop",
    );

    const enter = await send(ids, { type: "key", key: "enter" }, { expectedRevision: 1 });
    expect(enter.status).toBe(200);
    expect(tmux.sends[1]).toEqual(["send-keys", "-t", "%3", "Enter"]);
    const status = await (await app().request(`/${SID}/external-control`)).json();
    expect(status.bindingRevision).toBe(2);
  });

  it("answers a repeated operation from its receipt and never sends twice", async () => {
    const ids = await connected();
    const body = {
      ...ids,
      operationId: "op_repeat01",
      expectedRevision: 0,
      screenRevision: await screenRevision(),
      action: { type: "key", key: "enter" },
    };
    expect((await post("input", body)).status).toBe(200);
    const again = await post("input", body);
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ status: "accepted", replayed: true, revision: 1 });
    expect(tmux.sends).toHaveLength(1);

    const changed = await post("input", { ...body, action: { type: "key", key: "escape" } });
    expect(changed.status).toBe(409);
    expect((await changed.json()).code).toBe("OPERATION_CONFLICT");
    expect(tmux.sends).toHaveLength(1);
  });

  it("dispatches concurrent duplicates once", async () => {
    const ids = await connected();
    const body = {
      ...ids,
      operationId: "op_concurrent",
      expectedRevision: 0,
      screenRevision: await screenRevision(),
      action: { type: "key", key: "enter" },
    };
    const results = await Promise.all([post("input", body), post("input", body)]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect(tmux.sends).toHaveLength(1);
  });

  it("refuses a stale revision, a changed screen and a pane in copy mode, sending nothing", async () => {
    const ids = await connected();
    const stale = await send(ids, { type: "key", key: "enter" }, { expectedRevision: 5 });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: "REVISION_CHANGED", revision: 0 });

    const seen = await screenRevision();
    tmux.screen = "Do you want to proceed?\n❯ 1. Yes";
    const moved = await post("input", {
      ...ids,
      operationId: "op_screen01",
      expectedRevision: 0,
      screenRevision: seen,
      action: { type: "key", key: "enter" },
    });
    expect(moved.status).toBe(409);
    const movedBody = await moved.json();
    expect(movedBody.code).toBe("SCREEN_CHANGED");
    expect(movedBody.screenRevision).not.toBe(seen);

    tmux.inMode = true;
    const mode = await send(ids, { type: "text", text: "x" });
    expect(mode.status).toBe(409);
    expect(await mode.json()).toMatchObject({
      code: "INPUT_CONTEXT_UNVERIFIED",
      reason: "PANE_IN_MODE",
    });
    expect(tmux.sends).toEqual([]);
  });

  it("refuses input without the lease, or after disconnect, or after the binding changed", async () => {
    const ids = await connected();
    const forged = await send({ ...ids, leaseId: "lease_forged" }, { type: "text", text: "x" });
    expect(forged.status).toBe(409);
    expect((await forged.json()).code).toBe("LEASE_NOT_HELD");

    const off = await post("disconnect", ids);
    expect(await off.json()).toEqual({ released: true });
    const after = await send(ids, { type: "text", text: "x" });
    expect((await after.json()).code).toBe("LEASE_NOT_HELD");

    const again = await connected();
    const seen = await screenRevision();
    resolver = makeResolver({ startToken: async () => "linux:reused" });
    const reused = await send(again, { type: "text", text: "x" }, { screenRevision: seen });
    expect(reused.status).toBe(409);
    expect((await reused.json()).reason).toBe("BINDING_CHANGED");
    expect(service.heldLease(SID)).toBeNull();
    expect(tmux.sends).toEqual([]);
  });

  it("records a timed-out send as unknown and never retries it", async () => {
    const ids = await connected();
    tmux.sendError = new TmuxError("tmux timed out", "TMUX_TIMEOUT");
    const body = {
      ...ids,
      operationId: "op_timeout1",
      expectedRevision: 0,
      screenRevision: await screenRevision(),
      action: { type: "key", key: "enter" },
    };
    const res = await post("input", body);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "OUTCOME_UNKNOWN", reason: "unknown" });
    tmux.sendError = null;
    const retry = await post("input", body);
    expect(retry.status).toBe(409);
    expect((await retry.json()).code).toBe("OUTCOME_UNKNOWN");
    expect(tmux.sends).toEqual([]);
    expect(receipts.get("dev1", ids.bindingId, "op_timeout1")?.state).toBe("unknown");
    // The revision did not advance: nobody knows whether the key landed.
    const status = await (await app().request(`/${SID}/external-control`)).json();
    expect(status.bindingRevision).toBe(0);
  });

  it("records a refusal from tmux as rejected", async () => {
    const ids = await connected();
    tmux.sendError = new TmuxError("tmux command failed", "TMUX_FAILED");
    const res = await send(ids, { type: "text", text: "x" }, { operationId: "op_refused1" });
    expect(res.status).toBe(503);
    expect(receipts.get("dev1", ids.bindingId, "op_refused1")?.state).toBe("rejected");
  });

  it("rejects a malformed body without echoing its text", async () => {
    const ids = await connected();
    const res = await send(ids, { type: "text", text: "secret-token\n" });
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain("secret-token");
  });

  it("rate-limits per device", async () => {
    const ids = await connected();
    allow = false;
    const res = await send(ids, { type: "text", text: "x" });
    expect(res.status).toBe(429);
    expect(tmux.sends).toEqual([]);
  });

  it("disconnects with tmux gone, and never touches the agent", async () => {
    const ids = await connected();
    resolver = makeResolver({
      exec: async () => {
        throw new TmuxError("tmux server not running", "TMUX_NO_SERVER");
      },
    });
    const res = await post("disconnect", ids);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ released: true });
  });

  it("renews the lease only while binding and grant still hold", async () => {
    const ids = await connected();
    const ok = await post("renew", ids);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ leaseId: ids.leaseId, ttlMs: 30_000 });
    grants.revokeForDevice("dev1");
    const revoked = await post("renew", ids);
    expect(revoked.status).toBe(403);
    expect(service.heldLease(SID)).toBeNull();
  });

  it("projects a device-independent liveControl, checking first and bound after", async () => {
    const first = service.projection(proc(), SID);
    expect(first).toMatchObject({ available: false, reason: "CHECKING" });
    await vi.waitFor(() => expect(service.projection(proc(), SID).available).toBe(true));
    const bound = service.projection(proc(), SID);
    expect(bound).toEqual({
      available: true,
      runtime: "tmux",
      capabilities: { screen: true, input: true },
      bindingRevision: 0,
    });
    expect(service.projection(proc({ provider: "cursor" }), SID)).toMatchObject({
      available: false,
      reason: "PROVIDER_UNSUPPORTED",
    });
  });
});

describe("lifecycle actions while a lease is held", () => {
  it("refuses adopt and terminate until the device disconnects", async () => {
    let held = true;
    const handleAdopt = vi.fn(async () => {});
    const handleTerminate = vi.fn(async () => {});
    const routes = createSessionRoutes({
      handleAdopt,
      handleTerminate,
      featureFlagsConfig: () => ({ values: {} }),
      externalControlService: { heldLease: () => (held ? { leaseId: "lease_x" } : null) },
    } as unknown as ApiDeps);
    for (const action of ["adopt", "terminate"]) {
      const res = await routes.request(`/${SID}/${action}`, { method: "POST" });
      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe("CONTROL_LEASE_HELD");
    }
    expect(handleAdopt).not.toHaveBeenCalled();
    expect(handleTerminate).not.toHaveBeenCalled();
    held = false;
    await routes.request(`/${SID}/terminate`, { method: "POST" }, { outgoing: {} });
    expect(handleTerminate).toHaveBeenCalled();
  });
});

describe("CLI grant scopes", () => {
  it("grants view only by default, and input only with --input", async () => {
    const created: { scopes: string[] }[] = [];
    const logs: string[] = [];
    const deps = {
      log: { info: (m: string) => logs.push(m), error: (m: string) => logs.push(`E:${m}`) },
      device: () => ({ name: "Phone", usable: true }),
      resolve: () =>
        resolveBinding(proc(), SID, {
          exec: new FakeTmux().exec,
          sockets: [],
          bootId: async () => "boot",
          processTable: async () => table(),
          startToken: async () => "linux:123",
          currentConversation: async () => SID,
          otherAgentPids: () => [],
        }),
      createGrant: (input: { deviceId: string; ttlMs: number; scopes: ExternalControlScope[] }) => {
        created.push(input);
        return {
          grantId: "gr_x",
          deviceId: input.deviceId,
          sessionId: SID,
          bindingFingerprint: "fp",
          scopes: input.scopes,
          createdAt: 0,
          expiresAt: input.ttlMs,
          revokedAt: null,
        };
      },
    };
    await runExternalControlGrant({ session: SID, device: "d", ttl: "1h", yes: true }, deps);
    await runExternalControlGrant(
      { session: SID, device: "d", ttl: "1h", yes: true, input: true },
      deps,
    );
    expect(created.map((c) => c.scopes)).toEqual([["screen"], ["screen", "input"]]);
    expect(logs.some((l) => l.includes("TYPE INTO"))).toBe(true);
  });
});

describe("liveControl on session responses", () => {
  it("is added to external sessions only while a projector is set", async () => {
    const { SessionStore } = await import("../src/session-store");
    const store = new SessionStore();
    store.setDiscovered([proc()]);
    expect(store.get(SID, new Set())?.liveControl).toBeUndefined();
    store.setLiveControlProjector(() => ({
      available: true,
      runtime: "tmux",
      capabilities: { screen: true, input: true },
      bindingRevision: 0,
    }));
    expect(store.get(SID, new Set())?.liveControl).toMatchObject({ available: true });
    expect(store.list(new Set()).find((s) => s.id === SID)?.liveControl?.available).toBe(true);
    // No identity leaks onto the list: the projection has no pid, pane or socket.
    expect(JSON.stringify(store.get(SID, new Set())?.liveControl)).not.toMatch(/%\d|pts|\/tmp/);
    store.setLiveControlProjector(null);
    expect(store.get(SID, new Set())?.liveControl).toBeUndefined();
  });
});
