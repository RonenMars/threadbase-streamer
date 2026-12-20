import { execFileSync } from "child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { RuntimeStore } from "../src/db/runtime-store";
import type { Principal } from "../src/services/security/capabilities";
import { WorkspacesRepository } from "../src/workspaces/repository";
import {
  type ConversationGuard,
  type LaunchRequest,
  WorkspaceService,
  type WorkspaceServiceDeps,
} from "../src/workspaces/service";
import type { WorkspaceSnapshot } from "../src/workspaces/types";

/**
 * tmux Workspaces phase 2 against a real tmux server on a private socket:
 * approved-profile and agent launch, run binding, screen, restart of a dead
 * pane, close and stop behind confirmation tokens, receipts, and recovery of
 * an operation the streamer died in the middle of. Fixture processes only
 * (sleep, sh, echo, a stand-in agent script); never the user's default server.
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
const READER: Principal = { kind: "device", deviceId: "dev2", capabilities: ["session:control"] };
const CONV = "0f0e0d0c-0b0a-4009-8807-060504030201";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!TMUX)("tmux workspace process lifecycle on a real tmux server", () => {
  let dir: string;
  let root: string;
  let sock: string;
  let otherSock: string;
  let agentExe: string;
  let store: RuntimeStore;
  let repo: WorkspacesRepository;
  let clock = 0;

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
  const paneCount = () =>
    alive(sock) ? tmux("list-panes", "-a", "-F", "#{pane_id}").trim().split("\n").length : 0;

  const service = (over: Partial<WorkspaceServiceDeps> = {}) =>
    new WorkspaceService({
      config: () => ({ enabled: true, tmuxPath: TMUX as string, socketPath: sock }),
      repo: () => repo,
      browseRoot: () => root,
      host: () => ({ supported: true, persistence: "unverified" }),
      versionCheck: async () => true,
      // A clock that moves, so throttled refreshes still observe each step.
      now: () => {
        clock += 5_000;
        return clock;
      },
      locateAgent: () => agentExe,
      processCount: async () => 1,
      ...over,
    });

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "tb-wsl-"));
    chmodSync(dir, 0o700);
    sock = join(dir, "ws", "s");
    otherSock = join(dir, "other");
    root = join(dir, "projects");
    mkdirSync(join(root, "app", "sub"), { recursive: true });
    mkdirSync(join(dir, "outside"));
    symlinkSync(join(dir, "outside"), join(root, "app", "escape"));
    // Stand-in for an agent CLI: whatever flags it gets, it waits.
    agentExe = join(dir, "fake-agent");
    writeFileSync(agentExe, "#!/bin/sh\nexec /bin/sleep 600\n");
    chmodSync(agentExe, 0o755);
    raw(otherSock, "-f", "/dev/null", "new-session", "-d", "-s", "mine", "sleep", "600");
  });

  beforeEach(() => {
    store = RuntimeStore.open(join(dir, `runtime-${Math.random().toString(36).slice(2)}.db`));
    repo = new WorkspacesRepository(store.getDatabase());
    repo.createGrant("dev1", ["control"]);
    repo.createGrant("dev2", ["read"]);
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

  function approve(id: string, argv: string[], extra: { role?: string; cwdSubdir?: string } = {}) {
    return repo.upsertProfile({
      id,
      label: id,
      role: (extra.role ?? "dev-server") as "dev-server",
      executable: argv[0],
      executableReal: realpathSync(argv[0]),
      args: argv.slice(1),
      cwdSubdir: extra.cwdSubdir ?? "",
    });
  }

  async function workspace(svc: WorkspaceService): Promise<WorkspaceSnapshot> {
    const r = await svc.create(DEVICE, {
      operationId: `c-${Math.random().toString(36).slice(2)}`,
      name: "Mobile",
      projectPath: join(root, "app"),
    });
    if (!r.ok) throw new Error(`create failed: ${r.code}`);
    return r.body.workspace;
  }

  function launchReq(ws: WorkspaceSnapshot, over: Partial<LaunchRequest> = {}): LaunchRequest {
    return {
      operationId: `l-${Math.random().toString(36).slice(2)}`,
      expectedRevision: ws.revision,
      label: "Metro",
      launch: { kind: "approved-profile", profileId: "srv", revision: 1 },
      ...over,
    };
  }

  async function current(svc: WorkspaceService, id: string): Promise<WorkspaceSnapshot> {
    await svc.refresh({ force: true });
    const r = await svc.get(DEVICE, id);
    if (!r.ok) throw new Error(r.code);
    return r.body;
  }

  const paneOf = (ws: WorkspaceSnapshot, paneId: string) =>
    ws.windows.flatMap((w) => w.panes).find((p) => p.id === paneId);

  it("launches an approved profile into a new window, marked, verified and replayable", async () => {
    const svc = service();
    approve("srv", ["/bin/sleep", "600"]);
    const ws = await workspace(svc);
    const req = launchReq(ws);
    const r = await svc.launch(DEVICE, ws.id, req);
    expect(r).toMatchObject({ ok: true, status: 201 });
    if (!r.ok) return;
    const pane = paneOf(r.body.workspace, r.body.paneId);
    expect(pane).toMatchObject({ role: "dev-server", label: "Metro", processState: "running" });
    expect(pane?.capabilities).toMatchObject({ screen: true, close: true, restart: false });
    expect(r.body.workspace.state).toBe("active");
    expect(tmux("list-windows", "-a", "-F", "#{window_name}").trim().split("\n")).toHaveLength(2);
    const paneCmd = () =>
      tmux("list-panes", "-a", "-F", "#{@threadbase_pane_id} #{pane_current_command}");
    const launched = `${r.body.paneId} sleep`;
    for (let i = 0; i < 40 && !paneCmd().includes(launched); i++) await sleep(50);
    expect(paneCmd()).toContain(launched);

    // The same operation id again answers from the receipt: no second window.
    const again = await svc.launch(DEVICE, ws.id, req);
    expect(again).toMatchObject({ ok: true, status: 200, body: { paneId: r.body.paneId } });
    expect(paneCount()).toBe(2);
    expect(await svc.launch(DEVICE, ws.id, { ...req, label: "Other" })).toMatchObject({
      ok: false,
      code: "OPERATION_CONFLICT",
    });
    expect(svc.operation(DEVICE, req.operationId)).toMatchObject({
      ok: true,
      body: { kind: "launch", state: "succeeded" },
    });
    // Another device's receipt is not a directory to browse.
    expect(svc.operation(READER, req.operationId)).toMatchObject({ code: "OPERATION_NOT_FOUND" });
    expect(alive(otherSock)).toBe(true);
  });

  it("refuses stale revisions, unapproved profiles and read-only devices with zero tmux mutations", async () => {
    const svc = service();
    approve("srv", ["/bin/sleep", "600"]);
    const ws = await workspace(svc);
    const before = paneCount();

    expect(await svc.launch(DEVICE, ws.id, launchReq(ws, { expectedRevision: 0 }))).toMatchObject({
      code: "WORKSPACE_STALE",
      revision: ws.revision,
    });
    expect(
      await svc.launch(
        DEVICE,
        ws.id,
        launchReq(ws, { launch: { kind: "approved-profile", profileId: "nope", revision: 1 } }),
      ),
    ).toMatchObject({ code: "PROFILE_NOT_APPROVED", reason: "PROFILE_UNKNOWN" });
    approve("srv", ["/bin/sleep", "601"]); // revision 2: revision 1 is no longer approved
    expect(await svc.launch(DEVICE, ws.id, launchReq(ws))).toMatchObject({
      code: "PROFILE_NOT_APPROVED",
      reason: "PROFILE_REVISION_CHANGED",
    });
    repo.revokeProfile("srv");
    expect(
      await svc.launch(
        DEVICE,
        ws.id,
        launchReq(ws, { launch: { kind: "approved-profile", profileId: "srv", revision: 2 } }),
      ),
    ).toMatchObject({ code: "PROFILE_NOT_APPROVED", reason: "PROFILE_REVOKED" });
    approve("esc", ["/bin/sleep", "600"], { cwdSubdir: "escape" });
    expect(
      await svc.launch(
        DEVICE,
        ws.id,
        launchReq(ws, { launch: { kind: "approved-profile", profileId: "esc", revision: 1 } }),
      ),
    ).toMatchObject({ code: "PROFILE_NOT_APPROVED", reason: "CWD_UNAVAILABLE" });
    expect(await svc.launch(READER, ws.id, launchReq(ws))).toMatchObject({
      code: "WORKSPACE_NOT_GRANTED",
    });
    expect(paneCount()).toBe(before);
  });

  it("passes hostile argv through verbatim, never to a shell, and starts in the profile's subdir", async () => {
    const svc = service();
    const marker = join(dir, "pwned");
    approve("echo", ["/bin/echo", `#(touch ${marker})`, "$HOME", "a ; b"]);
    approve("insub", ["/bin/sleep", "600"], { cwdSubdir: "sub" });
    const ws = await workspace(svc);
    const r = await svc.launch(
      DEVICE,
      ws.id,
      launchReq(ws, { launch: { kind: "approved-profile", profileId: "echo", revision: 1 } }),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    await sleep(300);
    const screen = await svc.screen(READER, ws.id, r.body.paneId);
    expect(screen.ok).toBe(true);
    if (!screen.ok) return;
    expect(screen.body.lines.join("\n")).toContain(`#(touch ${marker}) $HOME a ; b`);
    expect(existsSync(marker)).toBe(false);
    const sub = await svc.launch(
      DEVICE,
      ws.id,
      launchReq(await current(svc, ws.id), {
        launch: { kind: "approved-profile", profileId: "insub", revision: 1 },
      }),
    );
    if (!sub.ok) throw new Error(sub.code);
    expect(tmux("list-panes", "-a", "-F", "#{@threadbase_pane_id}|#{pane_current_path}")).toContain(
      `${sub.body.paneId}|${join(root, "app", "sub")}`,
    );
  });

  it("restarts only a dead pane, as a new run of the same logical pane", async () => {
    const svc = service();
    approve("fail", ["/bin/sh", "-c", "exit 3"]);
    approve("srv", ["/bin/sleep", "600"]);
    const ws = await workspace(svc);
    const live = await svc.launch(DEVICE, ws.id, launchReq(ws));
    if (!live.ok) throw new Error(live.code);
    const r = await svc.launch(
      DEVICE,
      ws.id,
      launchReq(live.body.workspace, {
        launch: { kind: "approved-profile", profileId: "fail", revision: 1 },
      }),
    );
    if (!r.ok) throw new Error(r.code);
    await sleep(300);
    let snap = await current(svc, ws.id);
    const dead = paneOf(snap, r.body.paneId);
    expect(dead).toMatchObject({ processState: "failed", exitCode: 3 });
    expect(dead?.capabilities.restart).toBe(true);

    // A running pane is never restarted.
    expect(
      await svc.restart(DEVICE, ws.id, live.body.paneId, {
        operationId: "rs-live",
        expectedRevision: snap.revision,
      }),
    ).toMatchObject({ code: "PROCESS_STILL_RUNNING" });
    const livePid = tmux("list-panes", "-a", "-F", "#{@threadbase_pane_id} #{pane_pid}");

    const again = await svc.restart(DEVICE, ws.id, r.body.paneId, {
      operationId: "rs-1",
      expectedRevision: snap.revision,
    });
    expect(again.ok).toBe(true);
    if (!again.ok) return;
    expect(again.body.paneId).toBe(r.body.paneId);
    expect(again.body.runId).not.toBe(r.body.runId);
    // The other process was not touched.
    expect(tmux("list-panes", "-a", "-F", "#{@threadbase_pane_id} #{pane_pid}")).toContain(
      livePid.split("\n").find((l) => l.startsWith(live.body.paneId)),
    );

    // A profile changed since the pane ran can no longer restart it.
    await sleep(300);
    snap = await current(svc, ws.id);
    approve("fail", ["/bin/sh", "-c", "exit 4"]);
    expect(
      await svc.restart(DEVICE, ws.id, r.body.paneId, {
        operationId: "rs-2",
        expectedRevision: snap.revision,
      }),
    ).toMatchObject({ code: "PROFILE_NOT_APPROVED", reason: "PROFILE_REVISION_CHANGED" });
  });

  it("closes a pane only with a fresh, matching confirmation token", async () => {
    const svc = service();
    approve("srv", ["/bin/sleep", "600"]);
    const ws = await workspace(svc);
    const r = await svc.launch(DEVICE, ws.id, launchReq(ws));
    if (!r.ok) throw new Error(r.code);

    expect(
      await svc.close(DEVICE, ws.id, r.body.paneId, {
        operationId: "cl-0",
        confirmationToken: "wc_made-up",
      }),
    ).toMatchObject({ code: "CONFIRMATION_REQUIRED" });

    const preview = await svc.closePreview(DEVICE, ws.id, r.body.paneId);
    expect(preview).toMatchObject({
      ok: true,
      body: { endsWorkspace: false, panes: [{ paneId: r.body.paneId, processCount: 1 }] },
    });
    if (!preview.ok) return;
    // A topology change after the preview invalidates it.
    await svc.launch(DEVICE, ws.id, launchReq(r.body.workspace));
    expect(
      await svc.close(DEVICE, ws.id, r.body.paneId, {
        operationId: "cl-1",
        confirmationToken: preview.body.confirmationToken,
      }),
    ).toMatchObject({ code: "CONFIRMATION_REQUIRED" });
    expect(paneCount()).toBe(3);

    const fresh = await svc.closePreview(DEVICE, ws.id, r.body.paneId);
    if (!fresh.ok) throw new Error(fresh.code);
    const closed = await svc.close(DEVICE, ws.id, r.body.paneId, {
      operationId: "cl-2",
      confirmationToken: fresh.body.confirmationToken,
    });
    expect(closed.ok).toBe(true);
    if (!closed.ok) return;
    expect(paneOf(closed.body.workspace, r.body.paneId)).toBeUndefined();
    expect(closed.body.workspace.state).toBe("active");
    expect(paneCount()).toBe(2);
    // Spent tokens fail; the same operation id replays the receipt.
    expect(
      await svc.close(DEVICE, ws.id, r.body.paneId, {
        operationId: "cl-2",
        confirmationToken: fresh.body.confirmationToken,
      }),
    ).toMatchObject({ ok: true, status: 200 });
  });

  it("refuses to stop a workspace holding a pane it did not create, then stops a clean one", async () => {
    const svc = service();
    approve("srv", ["/bin/sleep", "600"]);
    const ws = await workspace(svc);
    const r = await svc.launch(DEVICE, ws.id, launchReq(ws));
    if (!r.ok) throw new Error(r.code);

    // A desktop user adds a window to the session.
    const session = tmux("list-sessions", "-F", "#{session_id}").trim();
    const stranger = tmux(
      "new-window",
      "-d",
      "-P",
      "-F",
      "#{pane_id}",
      "-t",
      `${session}:`,
      "sleep",
      "600",
    ).trim();
    expect(await svc.stopPreview(DEVICE, ws.id)).toMatchObject({
      code: "WORKSPACE_NOT_VERIFIED",
      reason: "unmanaged_pane",
    });
    tmux("kill-pane", "-t", stranger);

    const preview = await svc.stopPreview(DEVICE, ws.id);
    if (!preview.ok) throw new Error(preview.code);
    expect(preview.body.panes).toHaveLength(2);
    const stopped = await svc.stop(DEVICE, ws.id, {
      operationId: "st-1",
      confirmationToken: preview.body.confirmationToken,
    });
    expect(stopped).toMatchObject({ ok: true, body: { workspace: { state: "stopped" } } });
    expect(alive(sock) ? tmux("list-sessions", "-F", "#{session_id}").trim() : "").toBe("");
    expect(alive(otherSock)).toBe(true);
    const runs = store
      .getDatabase()
      .prepare("SELECT state, ended_reason FROM workspace_runs ORDER BY started_at")
      .all();
    expect(runs).toEqual([
      { state: "exited", ended_reason: "stopped" },
      { state: "exited", ended_reason: "stopped" },
    ]);
  });

  it("launches an agent, binds its conversation only on process evidence, and guards resume", async () => {
    let evidence: string | null = null;
    const guard = vi.fn<ConversationGuard>(async () => ({ ok: true }));
    const svc = service({
      conversationForPid: async () => evidence,
      conversationGuard: guard,
      claudeFlags: () => ({}),
    });
    const ws = await workspace(svc);
    const r = await svc.launch(
      DEVICE,
      ws.id,
      launchReq(ws, { label: "Claude", launch: { kind: "agent", provider: "claude-code" } }),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(paneOf(r.body.workspace, r.body.paneId)?.conversation).toBeUndefined();
    const argv = tmux("list-panes", "-a", "-F", "#{@threadbase_pane_id} #{pane_start_command}");
    expect(argv).toMatch(/--session-id [0-9a-f-]{36}/);

    evidence = CONV;
    let snap = await current(svc, ws.id);
    expect(paneOf(snap, r.body.paneId)?.conversation).toEqual({
      provider: "claude-code",
      id: CONV,
    });

    // The conversation is live in a workspace pane: a second writer is refused
    // before the injected guard is even asked.
    expect(
      await svc.launch(
        DEVICE,
        ws.id,
        launchReq(snap, {
          label: "Again",
          launch: { kind: "agent", provider: "claude-code", resumeConversationId: CONV },
        }),
      ),
    ).toMatchObject({ code: "CONVERSATION_BUSY", reason: "WORKSPACE_RUN" });
    expect(guard).not.toHaveBeenCalled();

    const other = "11111111-2222-4333-8444-555555555555";
    guard.mockResolvedValueOnce({ ok: false, code: "CONVERSATION_BUSY", reason: "jsonl_mtime" });
    snap = await current(svc, ws.id);
    const before = paneCount();
    expect(
      await svc.launch(
        DEVICE,
        ws.id,
        launchReq(snap, {
          label: "Resume",
          launch: { kind: "agent", provider: "claude-code", resumeConversationId: other },
        }),
      ),
    ).toMatchObject({ code: "CONVERSATION_BUSY" });
    expect(paneCount()).toBe(before);

    const ok = await svc.launch(
      DEVICE,
      ws.id,
      launchReq(snap, {
        label: "Resume",
        launch: { kind: "agent", provider: "claude-code", resumeConversationId: other },
      }),
    );
    expect(ok.ok).toBe(true);
    expect(tmux("list-panes", "-a", "-F", "#{pane_start_command}")).toContain(`--resume ${other}`);

    // Without the collision probe wired in, a resume is refused, not attempted unchecked.
    const bare = service();
    expect(
      await bare.launch(
        DEVICE,
        ws.id,
        launchReq(await current(bare, ws.id), {
          label: "x",
          launch: {
            kind: "agent",
            provider: "codex-cli",
            resumeConversationId: "22222222-2222-4333-8444-555555555555",
          },
        }),
      ),
    ).toMatchObject({ code: "RESUME_UNAVAILABLE" });
    expect(
      await bare.launch(
        DEVICE,
        ws.id,
        launchReq(await current(bare, ws.id), {
          label: "x",
          launch: { kind: "agent", provider: "cursor" },
        }),
      ),
    ).toMatchObject({ code: "PROVIDER_UNSUPPORTED" });
  });

  it("settles a launch the streamer died during from the pane marker, without re-running it", async () => {
    const svc = service();
    approve("srv", ["/bin/sleep", "600"]);
    const ws = await workspace(svc);
    const rec = repo.getRecord(ws.id);
    if (!rec) throw new Error("no record");

    // Intent written, then tmux created the pane, then the process died.
    const paneId = "33333333-2222-4333-8444-555555555555";
    const lostId = "44444444-2222-4333-8444-555555555555";
    for (const [id, op] of [
      [paneId, "op-crash"],
      [lostId, "op-lost"],
    ]) {
      repo.insertPane({
        workspaceId: ws.id,
        window: { id: `${id.slice(0, 8)}-0000-4000-8000-000000000000`, name: "x", position: 5 },
        windowId: `${id.slice(0, 8)}-0000-4000-8000-000000000000`,
        pane: {
          id,
          role: "dev-server",
          label: "x",
          launch: { kind: "approved-profile", profileId: "srv", revision: 1 },
        },
      });
      repo.insertOperation({
        operationId: op,
        principalId: "dev1",
        workspaceId: ws.id,
        kind: "launch",
        requestHash: "h",
        state: "pending",
        createdAt: 1,
        target: id,
      });
    }
    const tp = tmux(
      "new-window",
      "-d",
      "-P",
      "-F",
      "#{pane_id}",
      "-t",
      `${rec.workspace.tmuxSessionId}:`,
      "/usr/bin/env",
      "--",
      "/bin/sleep",
      "600",
    ).trim();
    tmux("set-option", "-p", "-t", tp, "@threadbase_pane_id", paneId);
    const before = paneCount();

    const restarted = service();
    const snap = await current(restarted, ws.id);
    expect(paneOf(snap, paneId)).toMatchObject({ processState: "running" });
    expect(paneOf(snap, lostId)).toBeUndefined();
    expect(snap.state).toBe("active");
    expect(paneCount()).toBe(before);
    expect(repo.getOperation("op-crash")?.state).toBe("succeeded");
    expect(repo.getOperation("op-lost")?.state).toBe("failed");
  });
});
