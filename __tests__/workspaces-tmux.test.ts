import { execFileSync } from "child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, statSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { RuntimeStore } from "../src/db/runtime-store";
import type { Principal } from "../src/services/security/capabilities";
import { WorkspacesRepository } from "../src/workspaces/repository";
import { sessionNameFor, WorkspaceService } from "../src/workspaces/service";

/**
 * tmux Workspaces phase 1 against a real tmux server on a private socket:
 * provisioning, reconcile across a simulated streamer restart, drift, a lost
 * server, and that nothing is ever relaunched. Never touches the user's
 * default server.
 */

function findTmux(): string | null {
  try {
    return execFileSync("sh", ["-c", "command -v tmux"], { encoding: "utf8" }).trim() || null;
  } catch {
    return null;
  }
}

const TMUX = process.platform === "win32" ? null : findTmux();
const DEVICE: Principal = { kind: "device", deviceId: "dev1", capabilities: ["session:control"] };

describe.skipIf(!TMUX)("tmux workspaces on a real tmux server", () => {
  let dir: string;
  let root: string;
  let sock: string;
  let otherSock: string;
  let store: RuntimeStore;
  let repo: WorkspacesRepository;

  const raw = (socket: string, ...args: string[]) =>
    execFileSync(TMUX as string, ["-S", socket, ...args], {
      encoding: "utf8",
      env: { ...process.env, TMUX: "" },
    });
  const tmux = (...args: string[]) => raw(sock, ...args);
  const alive = (socket: string) => {
    try {
      raw(socket, "-N", "list-sessions");
      return true;
    } catch {
      return false;
    }
  };

  const service = (now?: () => number) =>
    new WorkspaceService({
      config: () => ({ enabled: true, tmuxPath: TMUX as string, socketPath: sock }),
      repo: () => repo,
      browseRoot: () => root,
      host: () => ({ supported: true, persistence: "unverified" }),
      versionCheck: async () => true,
      ...(now && { now }),
    });

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "tb-wst-"));
    chmodSync(dir, 0o700);
    sock = join(dir, "ws", "s");
    otherSock = join(dir, "other");
    root = join(dir, "projects");
    mkdirSync(join(root, "app"), { recursive: true });
    // An unrelated user server that nothing here may touch.
    raw(otherSock, "-f", "/dev/null", "new-session", "-d", "-s", "mine", "sleep", "600");
  });

  beforeEach(() => {
    store = RuntimeStore.open(join(dir, `runtime-${Math.random().toString(36).slice(2)}.db`));
    repo = new WorkspacesRepository(store.getDatabase());
    repo.createGrant("dev1", ["control"]);
  });

  afterEach(() => {
    if (alive(sock)) tmux("kill-server");
    store.close();
  });

  afterAll(() => {
    try {
      raw(otherSock, "kill-server");
    } catch {}
    rmSync(dir, { recursive: true, force: true });
  });

  async function create(
    svc: WorkspaceService,
    operationId = "op1",
    projectPath = join(root, "app"),
  ) {
    const r = await svc.create(DEVICE, { operationId, name: "Mobile", projectPath });
    if (!r.ok) throw new Error(`create failed: ${r.code} ${r.reason ?? ""}`);
    return r;
  }

  it("provisions a dedicated server with an inert pane, markers and a private socket dir", async () => {
    const r = await create(service());
    expect(r.status).toBe(201);
    const ws = r.body.workspace;
    expect(ws.state).toBe("active");
    expect(ws.windows[0].panes[0]).toMatchObject({ role: "placeholder", processState: "running" });

    expect(statSync(join(dir, "ws")).mode & 0o777).toBe(0o700);
    const name = sessionNameFor(ws.id);
    expect(
      tmux("display-message", "-p", "-t", `=${name}:`, "#{@threadbase_workspace_id}").trim(),
    ).toBe(ws.id);
    expect(tmux("list-panes", "-a", "-F", "#{pane_current_command}").trim()).toBe("tail");
    expect(tmux("show-options", "-gv", "remain-on-exit").trim()).toBe("on");
    expect(tmux("display-message", "-p", "-t", `=${name}:`, "#{pane_current_path}").trim()).toBe(
      join(root, "app"),
    );
    expect(alive(otherSock)).toBe(true);
  });

  it("keeps the same process across a streamer restart and launches nothing", async () => {
    const first = await create(service());
    const pidBefore = tmux("list-panes", "-a", "-F", "#{pane_pid}").trim();

    // A fresh service over the same runtime.db is what a restart looks like.
    const restarted = service();
    await restarted.refresh({ force: true });
    const got = await restarted.get(DEVICE, first.body.workspace.id);
    expect(got).toMatchObject({ ok: true, body: { state: "active" } });
    expect(tmux("list-panes", "-a", "-F", "#{pane_pid}").trim()).toBe(pidBefore);
    expect(tmux("list-sessions", "-F", "#{session_id}").trim().split("\n")).toHaveLength(1);
  });

  it("replays an operation id instead of creating twice, and refuses a changed body", async () => {
    const svc = service();
    const a = await create(svc, "op-same");
    const b = await svc.create(DEVICE, {
      operationId: "op-same",
      name: "Mobile",
      projectPath: join(root, "app"),
    });
    expect(b).toMatchObject({ ok: true, status: 200 });
    if (b.ok) expect(b.body.workspace.id).toBe(a.body.workspace.id);
    expect(tmux("list-sessions", "-F", "#{session_id}").trim().split("\n")).toHaveLength(1);
    const c = await svc.create(DEVICE, {
      operationId: "op-same",
      name: "Other",
      projectPath: join(root, "app"),
    });
    expect(c).toMatchObject({ ok: false, status: 409, code: "OPERATION_CONFLICT" });
  });

  it("starts in a directory whose name holds a tmux format without running it", async () => {
    // A directory name cannot hold `/`, so the job finds its target through
    // the environment the server inherits from this process.
    const marker = join(dir, "PWNED");
    process.env.TBW_TEST_MARK = marker;
    const evil = join(root, "x#(touch $TBW_TEST_MARK)y");
    mkdirSync(evil);
    const r = await create(service(), "op-evil", evil);
    expect(r.body.workspace.state).toBe("active");
    await new Promise((res) => setTimeout(res, 300));
    expect(existsSync(marker)).toBe(false);
    const name = sessionNameFor(r.body.workspace.id);
    // display-message escapes `$` in its output, so read the process's own cwd.
    const panePid = tmux("display-message", "-p", "-t", `=${name}:`, "#{pane_pid}").trim();
    if (existsSync(`/proc/${panePid}/cwd`)) expect(readlinkSync(`/proc/${panePid}/cwd`)).toBe(evil);

    // Control: the same path unescaped does run the job, so the check above can fail.
    tmux("new-window", "-d", "-c", evil, "/usr/bin/env", "--", "/usr/bin/tail", "-f", "/dev/null");
    // tmux runs the #() job asynchronously; a loaded CI runner took over 2 s.
    for (let i = 0; i < 200 && !existsSync(marker); i++)
      await new Promise((res) => setTimeout(res, 50));
    expect(existsSync(marker)).toBe(true);
    delete process.env.TBW_TEST_MARK;
  });

  it("records an exit, reports desktop drift, and never relaunches", async () => {
    const svc = service();
    const r = await create(svc);
    const id = r.body.workspace.id;
    const name = sessionNameFor(id);

    const pid = Number(tmux("list-panes", "-t", `=${name}:`, "-F", "#{pane_pid}").trim());
    process.kill(pid, "SIGTERM");
    for (let i = 0; i < 50 && tmux("list-panes", "-a", "-F", "#{pane_dead}").trim() !== "1"; i++) {
      await new Promise((res) => setTimeout(res, 50));
    }
    await svc.refresh({ force: true });
    let snap = await svc.get(DEVICE, id);
    expect(snap.ok && snap.body.windows[0].panes[0].processState).toMatch(/exited|failed/);
    // remain-on-exit kept the dead pane; nothing respawned it.
    expect(tmux("list-panes", "-a", "-F", "#{pane_dead}").trim()).toBe("1");

    tmux(
      "split-window",
      "-d",
      "-t",
      `=${name}:`,
      "/usr/bin/env",
      "--",
      "/usr/bin/tail",
      "-f",
      "/dev/null",
    );
    await svc.refresh({ force: true });
    snap = await svc.get(DEVICE, id);
    expect(snap.ok && snap.body.state).toBe("degraded");
    expect(snap.ok && snap.body.drift).toEqual([{ kind: "unmanaged_pane" }]);
    expect(tmux("list-panes", "-a", "-F", "#{pane_id}").trim().split("\n")).toHaveLength(2);
  });

  it("marks a lost server stopped and does not adopt a new one on the same path", async () => {
    const svc = service();
    const r = await create(svc);
    tmux("kill-server");
    await svc.refresh({ force: true });
    let snap = await svc.get(DEVICE, r.body.workspace.id);
    expect(snap.ok && snap.body.state).toBe("stopped");
    expect(alive(sock)).toBe(false);

    // Someone starts a server on the same socket with a session of the same name.
    tmux(
      "-f",
      "/dev/null",
      "new-session",
      "-d",
      "-s",
      sessionNameFor(r.body.workspace.id),
      "sleep",
      "600",
    );
    await svc.refresh({ force: true });
    snap = await svc.get(DEVICE, r.body.workspace.id);
    expect(snap.ok && snap.body.state).toBe("stopped");
    expect(alive(otherSock)).toBe(true);
  });

  it("settles a create the streamer died in the middle of, without re-running it", async () => {
    // What a crash after new-session leaves: the intent row, a pending
    // operation, and a session with our name and markers on the server.
    const svc = service();
    const done = await create(svc, "op-a");
    const crashedId = "22222222-3333-4444-8555-666666666666";
    const paneId = "33333333-4444-4555-8666-777777777777";
    repo.transaction(() => {
      repo.insertWorkspace({
        workspace: {
          id: crashedId,
          name: "Crashed",
          projectPath: join(root, "app"),
          tmuxSessionName: sessionNameFor(crashedId),
        },
        window: { id: "44444444-5555-4666-8777-888888888888", name: "main", position: 0 },
        pane: { id: paneId, role: "placeholder", label: "Placeholder" },
        now: Date.now(),
      });
      repo.insertOperation({
        operationId: "op-crashed",
        principalId: "dev1",
        workspaceId: crashedId,
        kind: "create",
        requestHash: "h",
        state: "pending",
        createdAt: Date.now(),
      });
    });
    const out = tmux(
      "new-session",
      "-d",
      "-P",
      "-F",
      "#{session_id}|#{pane_id}",
      "-s",
      sessionNameFor(crashedId),
      "--",
      "/usr/bin/env",
      "--",
      "/usr/bin/tail",
      "-f",
      "/dev/null",
    ).trim();
    const [sid, pid] = out.split("|");
    tmux("set-option", "-t", sid, "@threadbase_workspace_id", crashedId);
    tmux("set-option", "-p", "-t", pid, "@threadbase_pane_id", paneId);

    const restarted = service();
    await restarted.refresh({ force: true });
    expect(repo.getOperation("op-crashed")?.state).toBe("succeeded");
    const snap = await restarted.get(DEVICE, crashedId);
    expect(snap.ok && snap.body.state).toBe("active");
    expect(tmux("list-sessions", "-F", "#{session_id}").trim().split("\n")).toHaveLength(2);
    expect((await restarted.get(DEVICE, done.body.workspace.id)).ok).toBe(true);
  });
});
