import { mkdtempSync, rmSync } from "fs";
import { Hono } from "hono";
import { tmpdir } from "os";
import { join } from "path";
import type { AppEnv } from "../src/api/app";
import { createWorkspaceRoutes } from "../src/api/routes/workspaces.routes";
import type { ApiDeps } from "../src/api/types/api-deps";
import { RuntimeStore } from "../src/db/runtime-store";
import { directArgv, escapeFormat, isManagedSessionName } from "../src/tmux/client";
import { parseSessions, parseTopology, type TopologyPane } from "../src/tmux/pane-inventory";
import { hostSupport, parseCgroupPath } from "../src/workspaces/host";
import type { LiveServer } from "../src/workspaces/managed-server";
import { type Observation, reconcileWorkspace } from "../src/workspaces/reconciler";
import { WorkspacesRepository } from "../src/workspaces/repository";
import { sessionNameFor, toSnapshot, WorkspaceService } from "../src/workspaces/service";
import type { WorkspaceRecord } from "../src/workspaces/types";

const WS = "11111111-2222-4333-8444-555555555555";
const PANE = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

describe("tmux command builders", () => {
  it("always hands tmux several arguments, so nothing goes through sh -c", () => {
    expect(directArgv(["/usr/bin/top"])).toEqual(["/usr/bin/env", "--", "/usr/bin/top"]);
  });

  it("refuses what tmux's own parser would split or a shell would resolve", () => {
    expect(() => directArgv(["/bin/echo", "a;"])).toThrow();
    expect(() => directArgv(["/bin/echo", ";"])).toThrow();
    expect(() => directArgv(["top"])).toThrow();
    expect(() => directArgv([])).toThrow();
    expect(() => directArgv(["/bin/echo", "a\u0000b"])).toThrow();
    // Measured verbatim on tmux 3.4.
    expect(directArgv(["/bin/echo", "c ; d", "#(x)", "#{pane_id}", "-x", "$HOME"])).toHaveLength(8);
  });

  it("makes a start directory inert to format expansion", () => {
    expect(escapeFormat("/p/x#(touch y)#{pane_id}")).toBe("/p/x##(touch y)##{pane_id}");
  });

  it("derives an opaque session name from the workspace id", () => {
    const name = sessionNameFor(WS);
    expect(name).toBe("tbw-111111112222");
    expect(isManagedSessionName(name)).toBe(true);
    expect(isManagedSessionName("tbw-x#(id)")).toBe(false);
  });
});

describe("topology parsing", () => {
  it("reads numeric fields, dedupes linked windows per session, and keeps only our markers", () => {
    const out = [
      `$1|@2|%3|100|0||0|${PANE}`,
      `$1|@2|%3|100|0||0|${PANE}`,
      "$1|@2|%4|101|1|7|1|not|a|marker",
      "$2|@2|%3|100|0||1|",
      "garbage",
      "$x|@2|%5|1|0||0|",
    ].join("\n");
    const panes = parseTopology(out);
    expect(panes).toHaveLength(3);
    expect(panes[0]).toMatchObject({ paneId: "%3", panePid: 100, paneMarker: PANE, dead: false });
    expect(panes[1]).toMatchObject({
      dead: true,
      deadStatus: 7,
      windowLinked: true,
      paneMarker: null,
    });
  });

  it("reads session markers", () => {
    expect(parseSessions(`$1|${WS}\n$2|hello|there\n`)).toEqual([
      { sessionId: "$1", workspaceMarker: WS },
      { sessionId: "$2", workspaceMarker: null },
    ]);
  });
});

describe("host support", () => {
  it("parses cgroup v2 and v1", () => {
    expect(
      parseCgroupPath("0::/user.slice/user-1000.slice/user@1000.service/app.slice/tb.service\n"),
    ).toBe("/user.slice/user-1000.slice/user@1000.service/app.slice/tb.service");
    expect(parseCgroupPath("12:pids:/x\n1:name=systemd:/system.slice/tb.service\n")).toBe(
      "/system.slice/tb.service",
    );
  });

  it("refuses a systemd service cgroup on Linux and allows an interactive scope", () => {
    const svc = () =>
      "0::/user.slice/user-1000.slice/user@1000.service/app.slice/threadbase-streamer.service\n";
    expect(hostSupport("linux", svc)).toMatchObject({ supported: false, reason: "SERVICE_CGROUP" });
    const scope = () => "0::/user.slice/user-1000.slice/session-2.scope\n";
    expect(hostSupport("linux", scope)).toMatchObject({
      supported: true,
      persistence: "unverified",
    });
    expect(hostSupport("darwin")).toMatchObject({ supported: true });
    expect(hostSupport("win32")).toMatchObject({
      supported: false,
      reason: "UNSUPPORTED_PLATFORM",
    });
  });
});

function record(over: Partial<WorkspaceRecord["workspace"]> = {}): WorkspaceRecord {
  return {
    workspace: {
      id: WS,
      name: "w",
      projectPath: "/p",
      ownership: "managed",
      state: "active",
      revision: 3,
      stale: false,
      tmuxSessionName: sessionNameFor(WS),
      tmuxSessionId: "$1",
      serverRef: "tmx_x",
      serverGeneration: "gen1",
      serverInstance: "inst-1",
      drift: [],
      observedAt: null,
      createdAt: 0,
      updatedAt: 0,
      archivedAt: null,
      ...over,
    },
    windows: [
      {
        id: "win",
        workspaceId: WS,
        name: "main",
        position: 0,
        tmuxWindowId: "@1",
        serverGeneration: "gen1",
      },
    ],
    panes: [
      {
        id: PANE,
        windowId: "win",
        role: "placeholder",
        label: "Placeholder",
        tmuxPaneId: "%1",
        serverGeneration: "gen1",
        currentRunId: "run1",
        revision: 0,
      },
    ],
    runs: new Map([
      [
        PANE,
        {
          id: "run1",
          paneId: PANE,
          provider: null,
          conversationId: null,
          pid: 500,
          processBirth: "linux:42",
          state: "running" as const,
          startedAt: 0,
          endedAt: null,
          exitCode: null,
        },
      ],
    ]),
  };
}

const server: LiveServer = {
  serverRef: "tmx_x",
  socketPath: "/s",
  generation: "gen1",
  serverPid: 9,
  instance: "inst-1",
};

function pane(over: Partial<TopologyPane> = {}): TopologyPane {
  return {
    sessionId: "$1",
    windowId: "@1",
    paneId: "%1",
    panePid: 500,
    dead: false,
    deadStatus: null,
    windowLinked: false,
    paneMarker: PANE,
    ...over,
  };
}

function live(
  panes: TopologyPane[],
  over: Partial<Extract<Observation, { kind: "live" }>> = {},
): Observation {
  return {
    kind: "live",
    server,
    sessions: [{ sessionId: "$1", workspaceMarker: WS }],
    panes,
    startTokens: new Map([[500, "linux:42"]]),
    ...over,
  };
}

describe("reconcileWorkspace", () => {
  it("leaves a matching workspace active and unchanged", () => {
    const { record: r, changed } = reconcileWorkspace(record(), live([pane()]), 1);
    expect(r.workspace.state).toBe("active");
    expect(r.runs.get(PANE)?.state).toBe("running");
    expect(changed).toBe(false);
  });

  it("marks a provably absent server stopped and the run unknown, not exited", () => {
    const { record: r, changed } = reconcileWorkspace(record(), { kind: "absent" }, 1);
    expect(r.workspace.state).toBe("stopped");
    expect(r.runs.get(PANE)?.state).toBe("unknown");
    expect(changed).toBe(true);
  });

  it("keeps last-known topology when the server cannot be asked", () => {
    const { record: r } = reconcileWorkspace(record(), { kind: "unreachable" }, 1);
    expect(r.workspace.state).toBe("unavailable");
    expect(r.workspace.stale).toBe(true);
    expect(r.runs.get(PANE)?.state).toBe("running");
  });

  it("treats a new server generation as lost, whatever ids and markers it shows", () => {
    const obs = live([pane()], { server: { ...server, generation: "gen2" } });
    expect(reconcileWorkspace(record(), obs, 1).record.workspace.state).toBe("stopped");
    const other = live([pane()], { server: { ...server, instance: "inst-2" } });
    expect(reconcileWorkspace(record(), other, 1).record.workspace.state).toBe("stopped");
  });

  it("stops a workspace whose session is gone", () => {
    const obs = live([], { sessions: [] });
    expect(reconcileWorkspace(record(), obs, 1).record.workspace.state).toBe("stopped");
  });

  it("records a dead pane's exit without relaunching it", () => {
    const { record: r } = reconcileWorkspace(
      record(),
      live([pane({ dead: true, deadStatus: 3 })]),
      7,
    );
    const run = r.runs.get(PANE);
    expect(run).toMatchObject({ state: "failed", exitCode: 3, endedAt: 7 });
    expect(r.workspace.state).toBe("active");
    expect(r.panes[0].currentRunId).toBe("run1");
  });

  it("flags a respawned or pid-reused process instead of trusting it", () => {
    const respawned = reconcileWorkspace(record(), live([pane({ panePid: 501 })]), 1).record;
    expect(respawned.workspace.drift).toContainEqual({ kind: "process_replaced", paneId: PANE });
    expect(respawned.runs.get(PANE)?.state).toBe("unbound");
    const reused = reconcileWorkspace(
      record(),
      live([pane()], { startTokens: new Map([[500, "linux:99"]]) }),
      1,
    ).record;
    expect(reused.runs.get(PANE)?.state).toBe("unbound");
    const unreadable = reconcileWorkspace(
      record(),
      live([pane()], { startTokens: new Map() }),
      1,
    ).record;
    expect(unreadable.workspace.drift).toContainEqual({
      kind: "identity_unverified",
      paneId: PANE,
    });
  });

  it("surfaces desktop changes as drift and does not revert them", () => {
    const split = reconcileWorkspace(
      record(),
      live([pane(), pane({ paneId: "%2", panePid: 600, paneMarker: null })]),
      1,
    ).record;
    expect(split.workspace.state).toBe("degraded");
    expect(split.workspace.drift).toEqual([{ kind: "unmanaged_pane" }]);

    const moved = reconcileWorkspace(
      record(),
      live([pane({ sessionId: "$9" })], {
        sessions: [
          { sessionId: "$1", workspaceMarker: WS },
          { sessionId: "$9", workspaceMarker: null },
        ],
      }),
      1,
    ).record;
    expect(moved.workspace.drift).toEqual([{ kind: "pane_moved", paneId: PANE }]);
    expect(moved.runs.get(PANE)?.state).toBe("unknown");

    const missing = reconcileWorkspace(record(), live([]), 1).record;
    expect(missing.workspace.drift).toEqual([{ kind: "pane_missing", paneId: PANE }]);
  });

  it("does not bind an unfinished create, and never touches an archived workspace", () => {
    const unbound = record({ state: "provisioning", tmuxSessionId: null, serverGeneration: null });
    expect(reconcileWorkspace(unbound, { kind: "absent" }, 1).record.workspace.state).toBe(
      "provisioning",
    );
    const archived = record({ state: "archived", archivedAt: 1 });
    expect(reconcileWorkspace(archived, { kind: "absent" }, 1).changed).toBe(false);
  });

  it("exposes no socket, tmux id or pid in the snapshot", () => {
    const snap = JSON.stringify(toSnapshot(record()));
    for (const secret of ["%1", "@1", "$1", "500", "gen1", "tmx_x", "inst-1", "linux:42", "tbw-"]) {
      expect(snap).not.toContain(secret);
    }
  });
});

describe("WorkspacesRepository and authorization", () => {
  let dir: string;
  let store: RuntimeStore;
  let repo: WorkspacesRepository;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tb-ws-repo-"));
    store = RuntimeStore.open(join(dir, "runtime.db"));
    repo = new WorkspacesRepository(store.getDatabase());
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function service() {
    return new WorkspaceService({
      config: () => ({ enabled: true, tmuxPath: "/bin/false", socketPath: join(dir, "s") }),
      repo: () => repo,
      browseRoot: () => dir,
      host: () => ({ supported: true, persistence: "unverified" }),
      versionCheck: async () => true,
    });
  }

  it("refuses the shared API key and ungranted devices", async () => {
    const svc = service();
    const legacy = await svc.list(
      { kind: "legacy", capabilities: ["session:control"] },
      { limit: 10, offset: 0 },
    );
    expect(legacy).toMatchObject({ ok: false, status: 403, code: "DEVICE_CREDENTIAL_REQUIRED" });
    const device = {
      kind: "device" as const,
      deviceId: "d1",
      capabilities: ["session:control" as const],
    };
    expect(await svc.list(device, { limit: 10, offset: 0 })).toMatchObject({
      code: "WORKSPACE_NOT_GRANTED",
    });
    repo.createGrant("d1", ["read"]);
    expect(await svc.list(device, { limit: 10, offset: 0 })).toMatchObject({ ok: true });
    const create = await svc.create(device, { operationId: "op1", name: "n", projectPath: dir });
    expect(create).toMatchObject({ ok: false, code: "WORKSPACE_NOT_GRANTED" });
  });

  it("control implies read, and revoking a device ends both", () => {
    repo.createGrant("d1", ["control"]);
    expect(repo.hasScope("d1", "read")).toBe(true);
    expect(repo.revokeGrantsForDevice("d1")).toBe(1);
    expect(repo.hasScope("d1", "read")).toBe(false);
  });

  it("refuses an unsupported host before touching tmux", async () => {
    repo.createGrant("d1", ["control"]);
    const svc = new WorkspaceService({
      config: () => ({ enabled: true, tmuxPath: "/bin/false", socketPath: join(dir, "s") }),
      repo: () => repo,
      browseRoot: () => dir,
      host: () => ({ supported: false, reason: "SERVICE_CGROUP", persistence: "not_supported" }),
    });
    const r = await svc.create(
      { kind: "device", deviceId: "d1", capabilities: ["session:control"] },
      { operationId: "op1", name: "n", projectPath: dir },
    );
    expect(r).toMatchObject({
      ok: false,
      status: 409,
      code: "UNSUPPORTED_HOST",
      reason: "SERVICE_CGROUP",
    });
    expect(repo.listWorkspaces({ limit: 10, offset: 0 })).toEqual([]);
  });

  it("refuses a project path outside the browse root", async () => {
    repo.createGrant("d1", ["control"]);
    const r = await service().create(
      { kind: "device", deviceId: "d1", capabilities: ["session:control"] },
      { operationId: "op1", name: "n", projectPath: "/etc" },
    );
    expect(r).toMatchObject({ ok: false, status: 400, code: "PROJECT_PATH_INVALID" });
  });
});

describe("/api/workspaces routes", () => {
  function app(flag: boolean, svc?: WorkspaceService) {
    const a = new Hono<AppEnv>();
    a.use(async (c, next) => {
      c.set("principal", { kind: "device", deviceId: "d1", capabilities: ["session:control"] });
      await next();
    });
    const deps = {
      featureFlagsConfig: () => ({ values: { tmuxWorkspaces: flag } }),
      runtimeStore: () => null,
      browseRoot: () => null,
      ...(svc && { workspaceService: () => svc }),
    } as unknown as Parameters<typeof createWorkspaceRoutes>[0] & Partial<ApiDeps>;
    a.route("/api/workspaces", createWorkspaceRoutes(deps));
    return a;
  }

  it("answers 404 on every route with the flag off", async () => {
    const a = app(false);
    for (const [method, path] of [
      ["GET", "/api/workspaces"],
      ["POST", "/api/workspaces"],
      ["GET", "/api/workspaces/x"],
    ]) {
      const res = await a.request(path, { method, body: method === "POST" ? "{}" : undefined });
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ code: "WORKSPACES_DISABLED" });
    }
  });

  it("rejects a body with extra fields such as a command or socket", async () => {
    const res = await app(true).request("/api/workspaces", {
      method: "POST",
      body: JSON.stringify({ operationId: "a", name: "n", projectPath: "/p", command: "sh" }),
    });
    expect(res.status).toBe(400);
  });
});
