import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { Hono } from "hono";
import { tmpdir } from "os";
import { join } from "path";
import { runProfileAdd } from "../cli/workspaces";
import type { AppEnv } from "../src/api/app";
import { createWorkspaceAuxRoutes } from "../src/api/routes/workspace-aux.routes";
import { createWorkspaceRoutes } from "../src/api/routes/workspaces.routes";
import { freshTerminalArgv } from "../src/handoff/command";
import { LaunchPaneSchema } from "../src/schemas/workspace.schema";
import { CONFIRMATION_TTL_MS, ConfirmationTokens } from "../src/workspaces/confirmations";
import {
  approvedForLaunch,
  checkProfileInput,
  profileSummary,
  resolveProfileCwd,
  validCwdSubdir,
} from "../src/workspaces/launch-profiles";
import type { LaunchProfile } from "../src/workspaces/repository";

const BINDING = {
  principalId: "dev1",
  workspaceId: "ws",
  kind: "close" as const,
  target: "pane",
  revision: 4,
  impactHash: "h",
};

describe("confirmation tokens", () => {
  it("are single-use and bound to device, target, revision and impact", () => {
    const t = new ConfirmationTokens(() => 0);
    const a = t.issue(BINDING).token;
    expect(t.consume(a, BINDING)).toEqual({ ok: true });
    expect(t.consume(a, BINDING)).toEqual({ ok: false, code: "CONFIRMATION_REQUIRED" });

    for (const change of [
      { principalId: "dev2" },
      { target: "other" },
      { revision: 5 },
      { impactHash: "h2" },
      { kind: "stop" as const },
    ]) {
      const tok = t.issue(BINDING).token;
      expect(t.consume(tok, { ...BINDING, ...change })).toMatchObject({ ok: false });
      // A mismatch spends it too: a token cannot be probed against several targets.
      expect(t.consume(tok, BINDING)).toMatchObject({ ok: false });
    }
  });

  it("expire", () => {
    let now = 0;
    const t = new ConfirmationTokens(() => now);
    const tok = t.issue(BINDING).token;
    now = CONFIRMATION_TTL_MS;
    expect(t.consume(tok, BINDING)).toEqual({ ok: false, code: "CONFIRMATION_EXPIRED" });
  });
});

// Workspaces are refused on Windows (hostSupport), and these cases need POSIX
// executables, exec bits and symlinks.
describe.skipIf(process.platform === "win32")("launch profiles", () => {
  let dir: string;
  let exe: string;

  beforeAll(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "tb-wsp-")));
    exe = join(dir, "run");
    writeFileSync(exe, "#!/bin/sh\n");
    chmodSync(exe, 0o755);
    mkdirSync(join(dir, "proj", "a"), { recursive: true });
    mkdirSync(join(dir, "elsewhere"));
    symlinkSync(join(dir, "elsewhere"), join(dir, "proj", "out"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const input = (over: Record<string, unknown> = {}) => ({
    id: "metro-dev",
    label: "Metro",
    role: "dev-server",
    executable: exe,
    args: ["start"],
    cwdSubdir: "",
    ...over,
  });

  it("accepts an absolute, runnable executable with safe argv", () => {
    expect(checkProfileInput(input())).toEqual({ ok: true, executableReal: exe });
  });

  it("refuses what tmux or a shell would reinterpret, and roles that are not processes", () => {
    expect(checkProfileInput(input({ executable: "npm" }))).toMatchObject({
      problem: "EXECUTABLE_NOT_ABSOLUTE",
    });
    expect(checkProfileInput(input({ args: ["a;"] }))).toMatchObject({
      problem: "UNSAFE_ARGUMENT",
    });
    expect(checkProfileInput(input({ args: ["a\u0000"] }))).toMatchObject({
      problem: "UNSAFE_ARGUMENT",
    });
    expect(checkProfileInput(input({ role: "agent" }))).toMatchObject({ problem: "INVALID_ROLE" });
    expect(checkProfileInput(input({ role: "placeholder" }))).toMatchObject({
      problem: "INVALID_ROLE",
    });
    expect(checkProfileInput(input({ id: "Bad Id" }))).toMatchObject({ problem: "INVALID_ID" });
    expect(checkProfileInput(input({ executable: join(dir, "missing") }))).toMatchObject({
      problem: "EXECUTABLE_NOT_FOUND",
    });
    expect(checkProfileInput(input({ cwdSubdir: "../x" }))).toMatchObject({
      problem: "INVALID_CWD",
    });
  });

  it("keeps a cwd scope inside the project, symlinks included", () => {
    expect(validCwdSubdir("")).toBe(true);
    expect(validCwdSubdir("apps/web")).toBe(true);
    for (const bad of ["/abs", "a/../b", "./a", "a//b", "a\\b"])
      expect(validCwdSubdir(bad)).toBe(false);
    const proj = join(dir, "proj");
    expect(resolveProfileCwd(proj, "a")).toBe(join(proj, "a"));
    expect(resolveProfileCwd(proj, "")).toBe(proj);
    expect(resolveProfileCwd(proj, "out")).toBeNull();
    expect(resolveProfileCwd(proj, "missing")).toBeNull();
  });

  it("is launchable only at its current revision, unrevoked, with the approved executable", () => {
    const p: LaunchProfile = {
      id: "metro-dev",
      revision: 2,
      label: "Metro",
      role: "dev-server",
      executable: exe,
      executableReal: exe,
      args: ["start"],
      cwdSubdir: "",
      createdAt: 0,
      updatedAt: 0,
      revokedAt: null,
    };
    expect(approvedForLaunch(p, 2)).toEqual({ ok: true, argv: [exe, "start"] });
    expect(approvedForLaunch(p, 1)).toMatchObject({ reason: "PROFILE_REVISION_CHANGED" });
    expect(approvedForLaunch({ ...p, revokedAt: 1 }, 2)).toMatchObject({
      reason: "PROFILE_REVOKED",
    });
    expect(approvedForLaunch(null, 2)).toMatchObject({ reason: "PROFILE_UNKNOWN" });
    expect(approvedForLaunch(p, 2, () => "/usr/bin/other")).toMatchObject({
      reason: "EXECUTABLE_CHANGED",
    });
    // What a client sees: no path, no argv.
    expect(Object.keys(profileSummary(p)).sort()).toEqual(["id", "label", "revision", "role"]);
  });

  it("CLI add refuses an unsafe command and approves a good one", () => {
    const lines: string[] = [];
    const log = { info: (m: string) => lines.push(m), error: (m: string) => lines.push(m) };
    const save = vi.fn((i) => ({ ...i, revision: 1, createdAt: 0, updatedAt: 0, revokedAt: null }));
    expect(
      runProfileAdd(
        "metro-dev",
        ["npm", "start"],
        { label: "Metro", role: "dev-server" },
        { log, save },
      ),
    ).toBe(1);
    expect(save).not.toHaveBeenCalled();
    expect(
      runProfileAdd(
        "metro-dev",
        [exe, "start"],
        { label: "Metro", role: "dev-server" },
        { log, save },
      ),
    ).toBe(0);
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({ executable: exe, executableReal: exe, args: ["start"] }),
    );
  });
});

describe("fresh terminal argv", () => {
  it("gives Claude its session id, model and effort, and Codex its directory", () => {
    expect(
      freshTerminalArgv(
        { provider: "claude-code", projectPath: "/p", model: "opus", effort: "high" },
        "sid",
        {},
      ),
    ).toEqual(["--session-id", "sid", "--model", "opus", "--effort", "high"]);
    expect(freshTerminalArgv({ provider: "codex-cli", projectPath: "/p" }, undefined, {})).toEqual([
      "--cd",
      "/p",
    ]);
  });
});

describe("launch request schema", () => {
  const base = {
    operationId: "op1",
    expectedRevision: 2,
    label: "Metro",
    launch: { kind: "approved-profile", profileId: "metro-dev", revision: 1 },
  };

  it("has no field that can carry a command, argv, path or environment", () => {
    expect(LaunchPaneSchema.safeParse(base).success).toBe(true);
    for (const extra of [
      { command: "sh" },
      { argv: ["/bin/sh"] },
      { cwd: "/" },
      { env: { A: "1" } },
      { launch: { ...base.launch, argv: ["x"] } },
      { launch: { kind: "agent", provider: "claude-code", args: ["--dangerously"] } },
      { launch: { kind: "shell" } },
      { placement: { kind: "split" } },
    ]) {
      expect(LaunchPaneSchema.safeParse({ ...base, ...extra }).success).toBe(false);
    }
  });
});

describe("phase 2 routes", () => {
  function app(flag: boolean) {
    const a = new Hono<AppEnv>();
    a.use(async (c, next) => {
      c.set("principal", { kind: "device", deviceId: "d1", capabilities: ["session:control"] });
      await next();
    });
    const deps = {
      featureFlagsConfig: () => ({ values: { tmuxWorkspaces: flag } }),
      runtimeStore: () => null,
      browseRoot: () => null,
    } as unknown as Parameters<typeof createWorkspaceRoutes>[0];
    a.route("/api/workspaces", createWorkspaceRoutes(deps));
    a.route("/", createWorkspaceAuxRoutes(deps));
    return a;
  }

  it("answers 404 on every phase 2 route with the flag off", async () => {
    const a = app(false);
    for (const [method, path] of [
      ["POST", "/api/workspaces/w/panes"],
      ["GET", "/api/workspaces/w/panes/p/screen"],
      ["POST", "/api/workspaces/w/panes/p/restart"],
      ["POST", "/api/workspaces/w/panes/p/close-preview"],
      ["POST", "/api/workspaces/w/panes/p/close"],
      ["POST", "/api/workspaces/w/stop-preview"],
      ["POST", "/api/workspaces/w/stop"],
      ["GET", "/api/workspace-profiles"],
      ["GET", "/api/workspace-operations/op"],
    ]) {
      const res = await a.request(path, { method, body: method === "POST" ? "{}" : undefined });
      expect(res.status, path).toBe(404);
      expect(await res.json()).toMatchObject({ code: "WORKSPACES_DISABLED" });
    }
  });

  it("refuses a close or stop without a confirmation token before touching anything", async () => {
    const a = app(true);
    for (const path of ["/api/workspaces/w/panes/p/close", "/api/workspaces/w/stop"]) {
      const res = await a.request(path, {
        method: "POST",
        body: JSON.stringify({ operationId: "op" }),
      });
      expect(res.status).toBe(400);
    }
  });
});
