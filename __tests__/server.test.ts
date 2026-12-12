import { ConversationScanner } from "@threadbase-sh/scanner";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync as nodeRealpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import WebSocket from "ws";
import { CodexPtyRunner } from "../src/codex-pty-runner";
import { ConversationCache } from "../src/conversation-cache";
import { CopilotPtyRunner } from "../src/copilot-pty-runner";
import { FEATURE_FLAG_LIST } from "../src/feature-flags";
import { CLAUDE_CODE_PROVIDER, CODEX_CLI_PROVIDER } from "../src/providers";
import { PTYManager } from "../src/pty-manager";
import {
  GRACE_MAX_DEFERS,
  IDLE_REAP_AFTER_MS,
  resolveIdleReapAfterMs,
  StreamerServer,
} from "../src/server";

// The ScannerManager StreamerServer owns (src/scanner-manager.ts). These suites
// drive scanner staleness directly rather than waiting on chokidar, so they
// reach into it the same way they used to reach into the server's own fields.
type ScannerManagerView = {
  stale: boolean;
  staleFiles: Set<string>;
  current: unknown;
  ready: Promise<unknown> | null;
  get: (skipStaleRescan?: boolean) => Promise<unknown>;
  rescanForRefresh: () => Promise<unknown>;
  isConversationSnapshotStale: (conv: unknown) => boolean;
  startBackgroundReconcile: (mode?: string) => void;
  markStaleDebounced: { (): void; flush(): void; cancel(): void };
};

// On Windows `fs.realpathSync` is a JS implementation that resolves symlinks
// but PRESERVES 8.3 short names, so `os.tmpdir()` stays
// `C:\Users\RUNNER~1\AppData\Local\Temp\…`. The server canonicalizes its
// browse root with `fs/promises.realpath` (src/server.ts:727), which is
// libuv-backed and EXPANDS them to `C:\Users\runneradmin\…`. Comparing one
// against the other fails on Windows and nowhere else. `.native` is the same
// libuv call the server makes; on POSIX it behaves identically to the JS one.
const realpathSync = nodeRealpathSync.native;

const FIXTURE_PROFILES = [
  {
    id: "test",
    label: "Test",
    configDir: join(__dirname, "./fixtures/contract-projects"),
    enabled: true,
    emoji: "🧪",
  },
];

// Isolate every server in this file from real host data: without this, a
// scanProfiles fixture alone still lets the scanner glob the developer's
// actual ~/.codex/sessions (codexRoots defaults there) and read/write the
// scanner package's shared persistent index at
// ~/.config/threadbase-scanner/index.db (unscoped by scanProfiles). Spread
// first in each StreamerServer config so a test-specific override still wins.
const HOST_ISOLATION = {
  codexRoots: [] as string[],
  cursorRoots: [] as string[],
  scannerPersistent: false,
};

// Ask the kernel for an ephemeral port at bind time. Probing for a free port
// up front and releasing it is a TOCTOU race: test files run in parallel, so
// another server can take the port between the probe's close() and our
// listen(), producing a flaky EADDRINUSE. Callers pass 0 to listen() and read
// the real port back off `srv.port`.
const EPHEMERAL_PORT = 0;
async function getRandomPort(): Promise<number> {
  return EPHEMERAL_PORT;
}

const API_KEY = "tb_test_key_for_integration_tests";

describe("StreamerServer", () => {
  let server: StreamerServer;
  let port: number;
  let baseUrl: string;
  let cacheDir: string;

  beforeEach(async () => {
    port = await getRandomPort();
    cacheDir = mkdtempSync(join(tmpdir(), "threadbase-server-test-"));
    server = new StreamerServer({
      ...HOST_ISOLATION,
      port,
      apiKey: API_KEY,
      localNoAuth: false,
      verbose: false,
      disableDb: true,
      cacheDir,
      scanProfiles: FIXTURE_PROFILES,
    });
    await server.listen(port, { awaitReady: true });
    port = server.port;
    baseUrl = `http://localhost:${port}`;
  });

  afterEach(async () => {
    await server.close();
  });

  describe("authentication", () => {
    it("rejects requests without auth", async () => {
      const res = await fetch(`${baseUrl}/api/info`);
      expect(res.status).toBe(401);
    });

    it("rejects requests with wrong key", async () => {
      const res = await fetch(`${baseUrl}/api/info`, {
        headers: { Authorization: "Bearer wrong_key" },
      });
      expect(res.status).toBe(401);
    });

    it("accepts requests with correct bearer token", async () => {
      const res = await fetch(`${baseUrl}/api/info`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      expect(res.status).toBe(200);
    });

    it("accepts auth via query param", async () => {
      const res = await fetch(`${baseUrl}/api/info?key=${API_KEY}`);
      expect(res.status).toBe(200);
    });
  });

  describe("GET /api/info", () => {
    it("returns server info", async () => {
      const res = await fetch(`${baseUrl}/api/info`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body).toHaveProperty("version");
      expect(body).toHaveProperty("machineName");
      expect(body).toHaveProperty("platform");
    });
  });

  describe("GET /api/sessions", () => {
    it("returns empty session list initially (legacy plain array)", async () => {
      const res = await fetch(`${baseUrl}/api/sessions`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(Array.isArray(body)).toBe(true);
    });

    it("returns the paginated envelope when ?limit is set", async () => {
      const res = await fetch(`${baseUrl}/api/sessions?limit=10`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(Array.isArray(body)).toBe(false);
      expect(body).toHaveProperty("sessions");
      expect(body).toHaveProperty("nextCursor");
      expect(body).toHaveProperty("total");
      expect(Array.isArray(body.sessions)).toBe(true);
      // total reflects whatever the OS-level discovery turns up in the test
      // env; we just assert it's a non-negative integer and the envelope
      // shape is correct.
      expect(typeof body.total).toBe("number");
      expect(body.total).toBeGreaterThanOrEqual(0);
    });

    it("uses the envelope when only ?sortBy is set", async () => {
      const res = await fetch(`${baseUrl}/api/sessions?sortBy=projectName`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toHaveProperty("sessions");
    });

    it("rejects an unknown sortBy with 400", async () => {
      const res = await fetch(`${baseUrl}/api/sessions?sortBy=bogus`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toMatch(/sortBy/);
    });

    it("rejects a malformed cursor with 400", async () => {
      const res = await fetch(`${baseUrl}/api/sessions?cursor=garbage!!!`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toMatch(/cursor/i);
    });

    it("rejects a limit outside 1..500 with 400", async () => {
      const tooBig = await fetch(`${baseUrl}/api/sessions?limit=9999`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      expect(tooBig.status).toBe(400);

      const tooSmall = await fetch(`${baseUrl}/api/sessions?limit=0`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      expect(tooSmall.status).toBe(400);
    });

    it("rejects an unknown status entry with 400", async () => {
      const res = await fetch(`${baseUrl}/api/sessions?status=running,bogus`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      expect(res.status).toBe(400);
    });
  });

  describe("GET /api/sessions/:id", () => {
    it("returns 404 for nonexistent session", async () => {
      const res = await fetch(`${baseUrl}/api/sessions/nonexistent`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      expect(res.status).toBe(404);
    });

    it("falls back to conversation cache and returns a resumable shape for known conversation ids", async () => {
      // Older mobile builds tap recents rows via /sessions/:id even though
      // those are conversation UUIDs. The fallback prevents a 404.
      // Warm the cache by hitting /api/conversations (it runs the scanner).
      const conversationsRes = await fetch(`${baseUrl}/api/conversations?refresh=1`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      }).then((r) => r.json());
      expect(conversationsRes.conversations.length).toBeGreaterThan(0);
      const conversationId = conversationsRes.conversations[0].id;

      const res = await fetch(`${baseUrl}/api/sessions/${conversationId}`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.id).toBe(conversationId);
      expect(body.type).toBe("conversation");
      expect(body.status).toBe("on_hold");
      // Same wire shape as a rehydrated stub — resumable, no live process (#438).
      expect(body.ownership).toBe("historical");
      expect(body.lifecycle).toBe("resumable");
      expect(body.lifecycleSource).toBe("reconcile");
      expect(body.ptyAttached).toBe(false);
    });
  });

  describe("POST /api/sessions/:id/input", () => {
    it("returns 400 for nonexistent session", async () => {
      const res = await fetch(`${baseUrl}/api/sessions/nonexistent/input`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ input: "hello" }),
      });
      expect(res.status).toBe(400);
    });
  });

  describe("POST /api/sessions/start provider", () => {
    let browseRoot: string;
    let previousBrowseRootEnv: string | undefined;

    beforeEach(async () => {
      await server.close();
      browseRoot = mkdtempSync(join(tmpdir(), "threadbase-browse-test-"));
      mkdirSync(join(browseRoot, "project"));
      previousBrowseRootEnv = process.env.THREADBASE_BROWSE_ROOT;
      process.env.THREADBASE_BROWSE_ROOT = browseRoot;
      server = new StreamerServer({
        ...HOST_ISOLATION,
        port,
        apiKey: API_KEY,
        localNoAuth: false,
        verbose: false,
        disableDb: true,
        cacheDir,
        browseRoot,
        scanProfiles: FIXTURE_PROFILES,
      });
      await server.listen(port, { awaitReady: true });
      port = server.port;
    });

    afterEach(() => {
      if (previousBrowseRootEnv === undefined) {
        delete process.env.THREADBASE_BROWSE_ROOT;
      } else {
        process.env.THREADBASE_BROWSE_ROOT = previousBrowseRootEnv;
      }
      rmSync(browseRoot, { recursive: true, force: true });
    });

    describe("unrestrictedBrowse flag", () => {
      let outside: string;

      beforeEach(() => {
        outside = realpathSync(mkdtempSync(join(tmpdir(), "threadbase-outside-test-")));
      });

      afterEach(() => {
        rmSync(outside, { recursive: true, force: true });
      });

      const restart = async (unrestrictedBrowse: boolean) => {
        await server.close();
        server = new StreamerServer({
          ...HOST_ISOLATION,
          port,
          apiKey: API_KEY,
          localNoAuth: false,
          verbose: false,
          disableDb: true,
          cacheDir,
          browseRoot,
          featureFlags: { unrestrictedBrowse },
          scanProfiles: FIXTURE_PROFILES,
        });
        await server.listen(port, { awaitReady: true });
        port = server.port;
        baseUrl = `http://127.0.0.1:${port}`;
      };

      const browse = (path: string) =>
        fetch(`${baseUrl}/api/browse?path=${encodeURIComponent(path)}`, {
          headers: { Authorization: `Bearer ${API_KEY}` },
        });

      const startCopilot = (path: string) =>
        fetch(`${baseUrl}/api/sessions/start`, {
          method: "POST",
          headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
          body: JSON.stringify({ path, provider: "copilot" }),
        });

      it("refuses a path outside the browse root by default", async () => {
        await restart(false);
        expect((await browse(outside)).status).toBe(400);
        expect((await startCopilot(outside)).status).toBe(400);
      });

      it("accepts it for browse and session start when on", async () => {
        await restart(true);
        const res = await browse(outside);
        expect(res.status).toBe(200);
        const spy = vi.spyOn(CopilotPtyRunner.prototype, "startFresh").mockResolvedValueOnce({
          id: "copilot-outside",
          provider: "copilot",
          projectPath: outside,
          projectName: "outside",
          branch: "",
          status: "running",
          startedAt: new Date(),
          completedAt: null,
          promptCount: 0,
          lastOutput: "",
        });
        try {
          expect((await startCopilot(outside)).status).toBe(200);
          expect(spy).toHaveBeenCalledTimes(1);
        } finally {
          spy.mockRestore();
        }
      });
    });

    it("starts Copilot without waiting for a semantic readiness signal", async () => {
      const spy = vi.spyOn(CopilotPtyRunner.prototype, "startFresh").mockResolvedValueOnce({
        id: "copilot-test",
        provider: "copilot",
        projectPath: join(browseRoot, "project"),
        projectName: "project",
        branch: "",
        status: "running",
        startedAt: new Date(),
        completedAt: null,
        promptCount: 0,
        lastOutput: "",
      });
      try {
        const res = await fetch(`${baseUrl}/api/sessions/start`, {
          method: "POST",
          headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            path: "project",
            provider: "copilot",
            systemPrompt: "must not inject",
          }),
        });
        expect(res.status).toBe(200);
        expect((await res.json()).session).toMatchObject({
          id: "copilot-test",
          provider: "copilot",
          status: "running",
        });
        expect(spy).toHaveBeenCalledWith(expect.objectContaining({ provider: "copilot" }));
        expect(spy.mock.calls[0][0].systemPrompt).toBeUndefined();
        expect(spy.mock.calls[0][0].model).toBeUndefined();
      } finally {
        spy.mockRestore();
      }
    });

    it("resumes a held managed Copilot without scanner history", async () => {
      const held = {
        id: "copilot-held",
        provider: "copilot" as const,
        projectPath: join(browseRoot, "project"),
        projectName: "project",
        branch: "",
        status: "idle" as const,
        startedAt: new Date(),
        completedAt: new Date(),
        promptCount: 1,
        lastOutput: "hello",
      };
      (server as any).sessionStore.addManaged(held);
      const spy = vi
        .spyOn(CopilotPtyRunner.prototype, "start")
        .mockResolvedValueOnce({ ...held, status: "running", completedAt: null });
      try {
        const res = await fetch(`${baseUrl}/api/sessions/resume`, {
          method: "POST",
          headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
          body: JSON.stringify({ sessionId: held.id, force: true }),
        });
        expect(res.status).toBe(201);
        expect(spy).toHaveBeenCalledWith(
          held.id,
          expect.objectContaining({ provider: "copilot", projectPath: held.projectPath }),
        );
        expect(spy.mock.calls[0][1].model).toBeUndefined();
      } finally {
        spy.mockRestore();
      }
    });

    it("defaults missing provider to claude-code", async () => {
      const sessionId = "039fd3ce-ad78-4980-b441-1cfa05edaec7";
      const startFreshSpy = vi
        .spyOn(PTYManager.prototype, "startFresh")
        .mockImplementationOnce(async () => {
          setImmediate(() => {
            (server as any).sessionStatusBus.emit(`status:${sessionId}`, "waiting_input");
          });
          return {
            id: sessionId,
            provider: "claude-code",
            projectPath: join(browseRoot, "project"),
            projectName: "project",
            branch: "",
            status: "running",
            startedAt: new Date(),
            completedAt: null,
            promptCount: 0,
            lastOutput: "",
          };
        });

      const res = await fetch(`${baseUrl}/api/sessions/start`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ path: "project" }),
      });

      expect(res.status).toBe(200);
      expect(startFreshSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: "claude-code",
          projectPath: realpathSync(join(browseRoot, "project")),
        }),
      );

      startFreshSpy.mockRestore();
    });

    describe("idempotencyKey", () => {
      const startWith = (body: Record<string, unknown>) =>
        fetch(`${baseUrl}/api/sessions/start`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${API_KEY}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ path: "project", ...body }),
        });

      // One mocked spawn per call, each with its own id, so a duplicate spawn
      // shows up as a second id rather than as a hidden second call. The first
      // spawn settles on `firstStatus` ("idle" fails it, null leaves it pending).
      const mockSpawns = (firstStatus: string | null = "waiting_input") => {
        let n = 0;
        return vi.spyOn(PTYManager.prototype, "startFresh").mockImplementation(async () => {
          const id = `0${++n}9fd3ce-ad78-4980-b441-1cfa05edaec7`;
          const status = n === 1 ? firstStatus : "waiting_input";
          setImmediate(() => {
            if (status) (server as any).sessionStatusBus.emit(`status:${id}`, status);
          });
          return {
            id,
            provider: "claude-code",
            projectPath: join(browseRoot, "project"),
            projectName: "project",
            branch: "",
            status: "running",
            startedAt: new Date(),
            completedAt: null,
            promptCount: 0,
            lastOutput: "",
          };
        });
      };

      // The phone lost signal before the 200 arrived and the user tapped retry.
      it("replays the first session when the same key is sent again", async () => {
        const spy = mockSpawns();
        const first = await startWith({ idempotencyKey: "tap-1" });
        const { session } = await first.json();
        // The replay reports the session as it is now, not as first answered.
        (server as any).sessionStore.updateManaged(session.id, { promptCount: 3 });
        const retry = await startWith({ idempotencyKey: "tap-1" });

        expect(first.status).toBe(200);
        expect(retry.status).toBe(200);
        expect((await retry.json()).session).toMatchObject({ id: session.id, promptCount: 3 });
        expect(spy).toHaveBeenCalledTimes(1);
        spy.mockRestore();
      });

      // Positive control for the test above: without a repeated key, two starts
      // are two sessions, so a `toHaveBeenCalledTimes(1)` can actually go red.
      it("starts a second session for a different key or no key", async () => {
        const spy = mockSpawns();
        await startWith({ idempotencyKey: "tap-1" });
        await startWith({ idempotencyKey: "tap-2" });
        await startWith({});
        await startWith({});

        expect(spy).toHaveBeenCalledTimes(4);
        spy.mockRestore();
      });

      // The retry lands while the first start is still waiting for readiness.
      it("replays a start that is still waiting for readiness", async () => {
        const spy = mockSpawns(null);
        const first = startWith({ idempotencyKey: "tap-inflight" });
        await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
        const retry = await startWith({ idempotencyKey: "tap-inflight" });
        const id = "019fd3ce-ad78-4980-b441-1cfa05edaec7";
        (server as any).sessionStatusBus.emit(`status:${id}`, "waiting_input");

        expect(retry.status).toBe(202);
        expect(await retry.json()).toEqual({ id, status: "pending" });
        expect((await first).status).toBe(200);
        expect(spy).toHaveBeenCalledTimes(1);
        spy.mockRestore();
      });

      it("spawns again when the keyed start failed", async () => {
        const spy = mockSpawns("idle");
        const failed = await startWith({ idempotencyKey: "tap-failed" });
        const retry = await startWith({ idempotencyKey: "tap-failed" });

        expect(failed.status).toBe(502);
        expect(retry.status).toBe(200);
        expect(spy).toHaveBeenCalledTimes(2);
        spy.mockRestore();
      });

      // Copilot answers 200 at spawn, with no readiness wait, so a retry must
      // replay that 200 rather than the 202 placeholder recorded at spawn.
      it("replays a Copilot start as the 200 it first answered", async () => {
        const spy = vi.spyOn(CopilotPtyRunner.prototype, "startFresh").mockResolvedValue({
          id: "copilot-idem",
          provider: "copilot",
          projectPath: join(browseRoot, "project"),
          projectName: "project",
          branch: "",
          status: "running",
          startedAt: new Date(),
          completedAt: null,
          promptCount: 0,
          lastOutput: "",
        });
        const first = await startWith({ provider: "copilot", idempotencyKey: "tap-copilot" });
        const retry = await startWith({ provider: "copilot", idempotencyKey: "tap-copilot" });

        expect(first.status).toBe(200);
        expect(retry.status).toBe(200);
        expect((await retry.json()).session.id).toBe("copilot-idem");
        expect(spy).toHaveBeenCalledTimes(1);
        spy.mockRestore();
      });

      it("rejects a malformed key before starting a PTY", async () => {
        const spy = mockSpawns();
        const res = await startWith({ idempotencyKey: 42 });

        expect(res.status).toBe(400);
        expect(spy).not.toHaveBeenCalled();
        spy.mockRestore();
      });
    });

    it("rejects invalid providers before starting a PTY", async () => {
      const startFreshSpy = vi.spyOn(PTYManager.prototype, "startFresh");

      const res = await fetch(`${baseUrl}/api/sessions/start`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ path: "project", provider: "other-cli" }),
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toBe("Invalid provider");
      expect(startFreshSpy).not.toHaveBeenCalled();

      startFreshSpy.mockRestore();
    });

    it("starts a codex-cli live session via the Codex runner", async () => {
      const sessionId = "049fd3ce-ad78-4980-b441-1cfa05edaec8";
      const claudeStartFreshSpy = vi.spyOn(PTYManager.prototype, "startFresh");
      const codexStartFreshSpy = vi
        .spyOn(CodexPtyRunner.prototype, "startFresh")
        .mockImplementationOnce(async () => {
          setImmediate(() => {
            (server as any).sessionStatusBus.emit(`status:${sessionId}`, "waiting_input");
          });
          return {
            id: sessionId,
            provider: "codex-cli",
            projectPath: join(browseRoot, "project"),
            projectName: "project",
            branch: "",
            status: "running",
            startedAt: new Date(),
            completedAt: null,
            promptCount: 0,
            lastOutput: "",
          };
        });

      const res = await fetch(`${baseUrl}/api/sessions/start`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ path: "project", provider: "codex-cli" }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.session.id).toBe(sessionId);
      expect(codexStartFreshSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: "codex-cli",
          projectPath: realpathSync(join(browseRoot, "project")),
        }),
      );
      expect(claudeStartFreshSpy).not.toHaveBeenCalled();

      claudeStartFreshSpy.mockRestore();
      codexStartFreshSpy.mockRestore();
    });

    it("omits systemPrompt for a fresh codex-cli session by default", async () => {
      const sessionId = "049fd3ce-ad78-4980-b441-1cfa05edaec9";
      const codexStartFreshSpy = vi
        .spyOn(CodexPtyRunner.prototype, "startFresh")
        .mockImplementationOnce(async () => {
          setImmediate(() => {
            (server as any).sessionStatusBus.emit(`status:${sessionId}`, "waiting_input");
          });
          return {
            id: sessionId,
            provider: "codex-cli",
            projectPath: join(browseRoot, "project"),
            projectName: "project",
            branch: "",
            status: "running",
            startedAt: new Date(),
            completedAt: null,
            promptCount: 0,
            lastOutput: "",
          };
        });

      const res = await fetch(`${baseUrl}/api/sessions/start`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ path: "project", provider: "codex-cli" }),
      });

      expect(res.status).toBe(200);
      const [callArgs] = codexStartFreshSpy.mock.calls[0];
      expect(callArgs).not.toHaveProperty("systemPrompt");

      codexStartFreshSpy.mockRestore();
    });

    it("sends systemPrompt for a fresh codex-cli session when codexSystemPromptEnabled is on", async () => {
      await server.close();
      server = new StreamerServer({
        ...HOST_ISOLATION,
        port,
        apiKey: API_KEY,
        localNoAuth: false,
        verbose: false,
        disableDb: true,
        cacheDir,
        browseRoot,
        scanProfiles: FIXTURE_PROFILES,
        codexSystemPromptEnabled: true,
      });
      await server.listen(port, { awaitReady: true });
      port = server.port;

      const sessionId = "049fd3ce-ad78-4980-b441-1cfa05edaeca";
      const codexStartFreshSpy = vi
        .spyOn(CodexPtyRunner.prototype, "startFresh")
        .mockImplementationOnce(async () => {
          setImmediate(() => {
            (server as any).sessionStatusBus.emit(`status:${sessionId}`, "waiting_input");
          });
          return {
            id: sessionId,
            provider: "codex-cli",
            projectPath: join(browseRoot, "project"),
            projectName: "project",
            branch: "",
            status: "running",
            startedAt: new Date(),
            completedAt: null,
            promptCount: 0,
            lastOutput: "",
          };
        });

      const res = await fetch(`${baseUrl}/api/sessions/start`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ path: "project", provider: "codex-cli" }),
      });

      expect(res.status).toBe(200);
      expect(codexStartFreshSpy).toHaveBeenCalledWith(
        expect.objectContaining({ systemPrompt: expect.any(String) }),
      );

      codexStartFreshSpy.mockRestore();
    });

    // Same outcome as the test above, reached through the feature-flag registry
    // rather than the legacy explicit ServerConfig field.
    it("sends systemPrompt for a fresh codex-cli session when the feature flag is on", async () => {
      await server.close();
      server = new StreamerServer({
        ...HOST_ISOLATION,
        port,
        apiKey: API_KEY,
        localNoAuth: false,
        verbose: false,
        disableDb: true,
        cacheDir,
        browseRoot,
        scanProfiles: FIXTURE_PROFILES,
        featureFlags: { codexSystemPrompt: true },
      });
      await server.listen(port, { awaitReady: true });
      port = server.port;

      const sessionId = "049fd3ce-ad78-4980-b441-1cfa05edaecb";
      const codexStartFreshSpy = vi
        .spyOn(CodexPtyRunner.prototype, "startFresh")
        .mockImplementationOnce(async () => {
          setImmediate(() => {
            (server as any).sessionStatusBus.emit(`status:${sessionId}`, "waiting_input");
          });
          return {
            id: sessionId,
            provider: "codex-cli",
            projectPath: join(browseRoot, "project"),
            projectName: "project",
            branch: "",
            status: "running",
            startedAt: new Date(),
            completedAt: null,
            promptCount: 0,
            lastOutput: "",
          };
        });

      const res = await fetch(`${baseUrl}/api/sessions/start`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ path: "project", provider: "codex-cli" }),
      });

      expect(res.status).toBe(200);
      expect(codexStartFreshSpy).toHaveBeenCalledWith(
        expect.objectContaining({ systemPrompt: expect.any(String) }),
      );

      codexStartFreshSpy.mockRestore();
    });

    // The legacy field is the highest precedence rung: an embedder that sets it
    // explicitly must not be overridden by a stray env var in the shell.
    it("lets the explicit codexSystemPromptEnabled field beat a falsy env var", async () => {
      const envVar = "THREADBASE_FEATURE_CODEX_SYSTEM_PROMPT";
      const envBefore = process.env[envVar];
      process.env[envVar] = "0";

      try {
        await server.close();
        server = new StreamerServer({
          ...HOST_ISOLATION,
          port,
          apiKey: API_KEY,
          localNoAuth: false,
          verbose: false,
          disableDb: true,
          cacheDir,
          browseRoot,
          scanProfiles: FIXTURE_PROFILES,
          codexSystemPromptEnabled: true,
        });
        await server.listen(port, { awaitReady: true });
        port = server.port;

        const sessionId = "049fd3ce-ad78-4980-b441-1cfa05edaecc";
        const codexStartFreshSpy = vi
          .spyOn(CodexPtyRunner.prototype, "startFresh")
          .mockImplementationOnce(async () => {
            setImmediate(() => {
              (server as any).sessionStatusBus.emit(`status:${sessionId}`, "waiting_input");
            });
            return {
              id: sessionId,
              provider: "codex-cli",
              projectPath: join(browseRoot, "project"),
              projectName: "project",
              branch: "",
              status: "running",
              startedAt: new Date(),
              completedAt: null,
              promptCount: 0,
              lastOutput: "",
            };
          });

        const res = await fetch(`${baseUrl}/api/sessions/start`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${API_KEY}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ path: "project", provider: "codex-cli" }),
        });

        expect(res.status).toBe(200);
        expect(codexStartFreshSpy).toHaveBeenCalledWith(
          expect.objectContaining({ systemPrompt: expect.any(String) }),
        );

        codexStartFreshSpy.mockRestore();
      } finally {
        if (envBefore === undefined) delete process.env[envVar];
        else process.env[envVar] = envBefore;
      }
    });

    it("exposes resolved flags on GET /api/config/feature-flags", async () => {
      const res = await fetch(`${baseUrl}/api/config/feature-flags`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        registry: { id: string }[];
        values: Record<string, boolean>;
      };

      // The registry ships with the values so a client renders from one round-trip.
      expect(body.registry.map((f) => f.id)).toEqual(FEATURE_FLAG_LIST.map((f) => f.id));
      // Total map: exactly the registry's keys, nothing more or less.
      expect(Object.keys(body.values).sort()).toEqual(FEATURE_FLAG_LIST.map((f) => f.id).sort());
      expect(body.values.codexSystemPrompt).toBe(false);
      // Read-only endpoint: no `persisted` field, unlike claude-flags.
      expect(body).not.toHaveProperty("persisted");
    });

    it("advertises featureFlags support on GET /api/info", async () => {
      const res = await fetch(`${baseUrl}/api/info`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });

      expect(res.status).toBe(200);
      expect((await res.json()) as { featureFlags?: boolean }).toMatchObject({
        featureFlags: true,
      });
    });
  });

  describe("Codex rollout-file binding", () => {
    let browseRoot: string;
    let codexRoot: string;
    let boundServer: StreamerServer;
    let boundPort: number;
    let boundBaseUrl: string;
    let previousBrowseRootEnv: string | undefined;

    beforeEach(async () => {
      boundPort = await getRandomPort();
      browseRoot = mkdtempSync(join(tmpdir(), "threadbase-browse-test-"));
      mkdirSync(join(browseRoot, "project"));
      codexRoot = mkdtempSync(join(tmpdir(), "threadbase-codex-root-"));
      previousBrowseRootEnv = process.env.THREADBASE_BROWSE_ROOT;
      process.env.THREADBASE_BROWSE_ROOT = browseRoot;
      boundServer = new StreamerServer({
        ...HOST_ISOLATION,
        port: boundPort,
        apiKey: API_KEY,
        localNoAuth: false,
        verbose: false,
        disableDb: true,
        cacheDir: mkdtempSync(join(tmpdir(), "threadbase-server-test-")),
        browseRoot,
        scanProfiles: FIXTURE_PROFILES,
        codexRoots: [codexRoot],
      });
      await boundServer.listen(boundPort);
      boundPort = boundServer.port;
      boundBaseUrl = `http://localhost:${boundPort}`;
    });

    afterEach(async () => {
      await boundServer.close();
      if (previousBrowseRootEnv === undefined) {
        delete process.env.THREADBASE_BROWSE_ROOT;
      } else {
        process.env.THREADBASE_BROWSE_ROOT = previousBrowseRootEnv;
      }
      rmSync(browseRoot, { recursive: true, force: true });
      rmSync(codexRoot, { recursive: true, force: true });
    });

    function writeRolloutFixture(codexSessionId: string, cwd: string, createdAt?: Date): void {
      const now = new Date();
      // The rollout lives in today's date-nested dir (that's what the poller
      // scans), but its session_meta timestamp can be back-dated to simulate a
      // stale same-cwd rollout from an earlier run.
      const created = createdAt ?? now;
      const dateDir = join(
        codexRoot,
        String(now.getFullYear()),
        String(now.getMonth() + 1).padStart(2, "0"),
        String(now.getDate()).padStart(2, "0"),
      );
      mkdirSync(dateDir, { recursive: true });
      const sessionMeta = {
        timestamp: created.toISOString(),
        type: "session_meta",
        payload: {
          id: codexSessionId,
          session_id: codexSessionId,
          cwd,
          timestamp: created.toISOString(),
        },
      };
      writeFileSync(
        join(dateDir, `rollout-2026-01-01T00-00-00-${codexSessionId}.jsonl`),
        `${JSON.stringify(sessionMeta)}\n`,
      );
    }

    async function waitForBoundFetchReady(): Promise<void> {
      for (let attempt = 0; attempt < 100; attempt++) {
        const response = await fetch(`${boundBaseUrl}/api/conversations/count`, {
          headers: { Authorization: `Bearer ${API_KEY}` },
        });
        if (response.status !== 503) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error("Bound server did not finish startup warm-up");
    }

    it("binds a matching-cwd rollout file to boundConversationId, leaving id/conversationId unchanged", async () => {
      const liveSessionId = "059fd3ce-ad78-4980-b441-1cfa05edaec9";
      const codexSessionId = "codex-persisted-id-abc123";
      const projectPath = realpathSync(join(browseRoot, "project"));

      const codexStartFreshSpy = vi
        .spyOn(CodexPtyRunner.prototype, "startFresh")
        .mockImplementationOnce(async () => {
          setImmediate(() => {
            (boundServer as any).sessionStatusBus.emit(`status:${liveSessionId}`, "waiting_input");
          });
          return {
            id: liveSessionId,
            provider: "codex-cli",
            projectPath,
            projectName: "project",
            branch: "",
            status: "running",
            startedAt: new Date(),
            completedAt: null,
            promptCount: 0,
            lastOutput: "",
          };
        });
      vi.spyOn(CodexPtyRunner.prototype, "hasSession").mockReturnValue(true);

      writeRolloutFixture(codexSessionId, projectPath);

      const startRes = await fetch(`${boundBaseUrl}/api/sessions/start`, {
        method: "POST",
        headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ path: "project", provider: "codex-cli" }),
      });
      expect(startRes.status).toBe(200);
      await waitForBoundFetchReady();

      // watchForCodexRollout's first synchronous tryWire() call already runs
      // inline before handleStartSession returns, so no poll wait is needed
      // for this fixture (file exists before start is called).
      const detailRes = await fetch(`${boundBaseUrl}/api/sessions/${liveSessionId}`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      const detail = await detailRes.json();

      expect(detail.id).toBe(liveSessionId);
      expect(detail.conversationId).toBe(liveSessionId);
      expect(detail.boundConversationId).toBe(codexSessionId);

      codexStartFreshSpy.mockRestore();
      vi.restoreAllMocks();
    });

    it("resolves GET /api/conversations/:placeholderId via boundConversationId and serves Codex messages", async () => {
      const liveSessionId = "159fd3ce-ad78-4980-b441-1cfa05edaec9";
      const codexSessionId = "codex-persisted-id-messages";
      const projectPath = realpathSync(join(browseRoot, "project"));

      const now = new Date();
      const dateDir = join(
        codexRoot,
        String(now.getFullYear()),
        String(now.getMonth() + 1).padStart(2, "0"),
        String(now.getDate()).padStart(2, "0"),
      );
      mkdirSync(dateDir, { recursive: true });
      const lines = [
        {
          timestamp: now.toISOString(),
          type: "session_meta",
          payload: {
            id: codexSessionId,
            session_id: codexSessionId,
            cwd: projectPath,
            timestamp: now.toISOString(),
          },
        },
        {
          timestamp: now.toISOString(),
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [
              { type: "input_text", text: "# AGENTS.md instructions\n\n<INSTRUCTIONS>\nhide me" },
            ],
          },
        },
        {
          timestamp: now.toISOString(),
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "real user question" }],
          },
        },
        {
          timestamp: now.toISOString(),
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "real assistant reply" }],
          },
        },
      ];
      writeFileSync(
        join(dateDir, `rollout-2026-01-01T00-00-00-${codexSessionId}.jsonl`),
        `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`,
      );

      const codexStartFreshSpy = vi
        .spyOn(CodexPtyRunner.prototype, "startFresh")
        .mockImplementationOnce(async () => {
          setImmediate(() => {
            (boundServer as any).sessionStatusBus.emit(`status:${liveSessionId}`, "waiting_input");
          });
          return {
            id: liveSessionId,
            provider: "codex-cli",
            projectPath,
            projectName: "project",
            branch: "",
            status: "running",
            startedAt: new Date(),
            completedAt: null,
            promptCount: 0,
            lastOutput: "",
          };
        });
      vi.spyOn(CodexPtyRunner.prototype, "hasSession").mockReturnValue(true);
      // PtyManager.hasSession is what findConversationByUuid live-bypass checks.
      vi.spyOn((boundServer as any).ptyManager, "hasSession").mockImplementation(
        (id: string) => id === liveSessionId,
      );

      const startRes = await fetch(`${boundBaseUrl}/api/sessions/start`, {
        method: "POST",
        headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ path: "project", provider: "codex-cli" }),
      });
      expect(startRes.status).toBe(200);
      await waitForBoundFetchReady();

      // Placeholder id (what mobile used to request) must resolve via boundConversationId.
      const byPlaceholder = await fetch(
        `${boundBaseUrl}/api/conversations/${liveSessionId}?msg_limit=80`,
        { headers: { Authorization: `Bearer ${API_KEY}` } },
      );
      expect(byPlaceholder.status).toBe(200);
      const placeholderBody = await byPlaceholder.json();
      const roles = (placeholderBody.messages ?? []).map((m: { role: string }) => m.role);
      const texts = (placeholderBody.messages ?? []).map((m: { text: string }) => m.text);
      expect(texts.some((t: string) => t.includes("AGENTS.md"))).toBe(false);
      expect(texts).toContain("real user question");
      expect(texts).toContain("real assistant reply");
      expect(roles).toEqual(["user", "assistant"]);

      // Bound Codex UUID also works directly.
      const byBound = await fetch(
        `${boundBaseUrl}/api/conversations/${codexSessionId}?msg_limit=80`,
        { headers: { Authorization: `Bearer ${API_KEY}` } },
      );
      expect(byBound.status).toBe(200);
      const boundBody = await byBound.json();
      expect((boundBody.messages ?? []).map((m: { text: string }) => m.text)).toContain(
        "real user question",
      );

      codexStartFreshSpy.mockRestore();
      vi.restoreAllMocks();
    });

    it("msg_limit on bound id serves the injection-filtered list through a scanner page", async () => {
      // Regression: handleGetConversation used to call getConversationPage after
      // building `filtered`, which re-read the unfiltered LRU and dropped the
      // newest user turn while surfacing AGENTS.md — mobile always sends msg_limit=80.
      // The page is now read first and filtered by the scanner with our predicate.
      const liveSessionId = "259fd3ce-ad78-4980-b441-1cfa05edaec9";
      const codexSessionId = "codex-persisted-id-msg-limit";
      const projectPath = realpathSync(join(browseRoot, "project"));

      const now = new Date();
      const dateDir = join(
        codexRoot,
        String(now.getFullYear()),
        String(now.getMonth() + 1).padStart(2, "0"),
        String(now.getDate()).padStart(2, "0"),
      );
      mkdirSync(dateDir, { recursive: true });
      const lines = [
        {
          timestamp: now.toISOString(),
          type: "session_meta",
          payload: {
            id: codexSessionId,
            session_id: codexSessionId,
            cwd: projectPath,
            timestamp: now.toISOString(),
          },
        },
        {
          timestamp: now.toISOString(),
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [
              { type: "input_text", text: "# AGENTS.md instructions\n\n<INSTRUCTIONS>\nhide me" },
            ],
          },
        },
        {
          timestamp: now.toISOString(),
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "first user turn" }],
          },
        },
        {
          timestamp: now.toISOString(),
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "first assistant reply" }],
          },
        },
        {
          timestamp: now.toISOString(),
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "second user turn" }],
          },
        },
        {
          timestamp: now.toISOString(),
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "second assistant reply" }],
          },
        },
      ];
      writeFileSync(
        join(dateDir, `rollout-2026-01-01T00-00-00-${codexSessionId}.jsonl`),
        `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`,
      );

      // The page is now read through the scanner (#505), so the guard is that it
      // is asked for with the streamer's own injected-context check: the scanner's
      // default would keep this server's argv prompt as a user turn.
      const scannerProto = (await import("@threadbase-sh/scanner")).ConversationScanner
        .prototype as unknown as {
        getConversationPage: (...args: unknown[]) => unknown;
      };
      const originalGetPage = scannerProto.getConversationPage;
      const pageOptions: Array<{ isInjectedContext?: unknown }> = [];
      scannerProto.getConversationPage = function (this: unknown, id: unknown, options: unknown) {
        pageOptions.push(options as { isInjectedContext?: unknown });
        return originalGetPage.call(this, id, options);
      };

      const codexStartFreshSpy = vi
        .spyOn(CodexPtyRunner.prototype, "startFresh")
        .mockImplementationOnce(async () => {
          setImmediate(() => {
            (boundServer as any).sessionStatusBus.emit(`status:${liveSessionId}`, "waiting_input");
          });
          return {
            id: liveSessionId,
            provider: "codex-cli",
            projectPath,
            projectName: "project",
            branch: "",
            status: "running",
            startedAt: new Date(),
            completedAt: null,
            promptCount: 0,
            lastOutput: "",
          };
        });
      vi.spyOn(CodexPtyRunner.prototype, "hasSession").mockReturnValue(true);
      vi.spyOn((boundServer as any).ptyManager, "hasSession").mockImplementation(
        (id: string) => id === liveSessionId,
      );

      try {
        const startRes = await fetch(`${boundBaseUrl}/api/sessions/start`, {
          method: "POST",
          headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
          body: JSON.stringify({ path: "project", provider: "codex-cli" }),
        });
        expect(startRes.status).toBe(200);
        await waitForBoundFetchReady();

        const byBound = await fetch(
          `${boundBaseUrl}/api/conversations/${codexSessionId}?msg_limit=80`,
          { headers: { Authorization: `Bearer ${API_KEY}` } },
        );
        expect(byBound.status).toBe(200);
        const body = await byBound.json();
        const texts = (body.messages ?? []).map((m: { text: string }) => m.text);
        expect(texts.some((t: string) => t.includes("AGENTS.md"))).toBe(false);
        expect(texts).toContain("first user turn");
        expect(texts).toContain("second user turn");
        expect(texts).toContain("second assistant reply");
        expect(body.message_pagination?.total).toBe(4);
        expect(pageOptions.length).toBeGreaterThan(0);
        expect(typeof pageOptions[0].isInjectedContext).toBe("function");
      } finally {
        scannerProto.getConversationPage = originalGetPage;
        codexStartFreshSpy.mockRestore();
        vi.restoreAllMocks();
      }
    });

    it("ignores a rollout file whose cwd does not match the session's projectPath", async () => {
      const liveSessionId = "069fd3ce-ad78-4980-b441-1cfa05edaeca";
      const projectPath = realpathSync(join(browseRoot, "project"));

      const codexStartFreshSpy = vi
        .spyOn(CodexPtyRunner.prototype, "startFresh")
        .mockImplementationOnce(async () => {
          setImmediate(() => {
            (boundServer as any).sessionStatusBus.emit(`status:${liveSessionId}`, "waiting_input");
          });
          return {
            id: liveSessionId,
            provider: "codex-cli",
            projectPath,
            projectName: "project",
            branch: "",
            status: "running",
            startedAt: new Date(),
            completedAt: null,
            promptCount: 0,
            lastOutput: "",
          };
        });
      vi.spyOn(CodexPtyRunner.prototype, "hasSession").mockReturnValue(true);

      writeRolloutFixture("unrelated-session-id", "/some/other/unrelated/path");

      const startRes = await fetch(`${boundBaseUrl}/api/sessions/start`, {
        method: "POST",
        headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ path: "project", provider: "codex-cli" }),
      });
      expect(startRes.status).toBe(200);
      await waitForBoundFetchReady();

      const detailRes = await fetch(`${boundBaseUrl}/api/sessions/${liveSessionId}`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      const detail = await detailRes.json();

      expect(detail.boundConversationId).toBeUndefined();

      codexStartFreshSpy.mockRestore();
      vi.restoreAllMocks();
    });

    it("ignores a stale same-cwd rollout created before the session started", async () => {
      const liveSessionId = "079fd3ce-ad78-4980-b441-1cfa05edaecb";
      const projectPath = realpathSync(join(browseRoot, "project"));

      const codexStartFreshSpy = vi
        .spyOn(CodexPtyRunner.prototype, "startFresh")
        .mockImplementationOnce(async () => {
          setImmediate(() => {
            (boundServer as any).sessionStatusBus.emit(`status:${liveSessionId}`, "waiting_input");
          });
          return {
            id: liveSessionId,
            provider: "codex-cli",
            projectPath,
            projectName: "project",
            branch: "",
            status: "running",
            startedAt: new Date(),
            completedAt: null,
            promptCount: 0,
            lastOutput: "",
          };
        });
      vi.spyOn(CodexPtyRunner.prototype, "hasSession").mockReturnValue(true);

      // Same cwd, but written a full minute before this session started.
      writeRolloutFixture("stale-codex-id", projectPath, new Date(Date.now() - 60_000));

      const startRes = await fetch(`${boundBaseUrl}/api/sessions/start`, {
        method: "POST",
        headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ path: "project", provider: "codex-cli" }),
      });
      expect(startRes.status).toBe(200);
      await waitForBoundFetchReady();

      const detailRes = await fetch(`${boundBaseUrl}/api/sessions/${liveSessionId}`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      const detail = await detailRes.json();

      expect(detail.boundConversationId).toBeUndefined();

      codexStartFreshSpy.mockRestore();
      vi.restoreAllMocks();
    });

    it("does not bind a codex id already bound to another live session", async () => {
      const liveSessionId = "089fd3ce-ad78-4980-b441-1cfa05edaecc";
      const otherSessionId = "099fd3ce-ad78-4980-b441-1cfa05edaecd";
      const codexSessionId = "shared-codex-id";
      const projectPath = realpathSync(join(browseRoot, "project"));

      // Another live session already owns this codex id.
      (boundServer as any).sessionStore.addManaged({
        id: otherSessionId,
        provider: "codex-cli",
        projectPath,
        projectName: "project",
        branch: "",
        status: "running",
        startedAt: new Date(),
        completedAt: null,
        promptCount: 0,
        lastOutput: "",
        boundConversationId: codexSessionId,
      });

      const codexStartFreshSpy = vi
        .spyOn(CodexPtyRunner.prototype, "startFresh")
        .mockImplementationOnce(async () => {
          setImmediate(() => {
            (boundServer as any).sessionStatusBus.emit(`status:${liveSessionId}`, "waiting_input");
          });
          return {
            id: liveSessionId,
            provider: "codex-cli",
            projectPath,
            projectName: "project",
            branch: "",
            status: "running",
            startedAt: new Date(),
            completedAt: null,
            promptCount: 0,
            lastOutput: "",
          };
        });
      vi.spyOn(CodexPtyRunner.prototype, "hasSession").mockReturnValue(true);

      writeRolloutFixture(codexSessionId, projectPath);

      const startRes = await fetch(`${boundBaseUrl}/api/sessions/start`, {
        method: "POST",
        headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ path: "project", provider: "codex-cli" }),
      });
      expect(startRes.status).toBe(200);
      await waitForBoundFetchReady();

      const detailRes = await fetch(`${boundBaseUrl}/api/sessions/${liveSessionId}`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      const detail = await detailRes.json();

      expect(detail.boundConversationId).toBeUndefined();

      codexStartFreshSpy.mockRestore();
      vi.restoreAllMocks();
    });

    it("wires the bound rollout into the live path: replays lines and broadcasts session_update", async () => {
      const liveSessionId = "0a9fd3ce-ad78-4980-b441-1cfa05edaece";
      const codexSessionId = "codex-live-wire-id";
      const projectPath = realpathSync(join(browseRoot, "project"));

      const codexStartFreshSpy = vi
        .spyOn(CodexPtyRunner.prototype, "startFresh")
        .mockImplementationOnce(async () => {
          setImmediate(() => {
            (boundServer as any).sessionStatusBus.emit(`status:${liveSessionId}`, "waiting_input");
          });
          return {
            id: liveSessionId,
            provider: "codex-cli",
            projectPath,
            projectName: "project",
            branch: "",
            status: "running",
            startedAt: new Date(),
            completedAt: null,
            promptCount: 0,
            lastOutput: "",
          };
        });
      vi.spyOn(CodexPtyRunner.prototype, "hasSession").mockReturnValue(true);

      // Connect a WS client before starting so it receives the replay + update.
      const events: any[] = [];
      const ws = new WebSocket(`ws://localhost:${boundPort}/ws?key=${API_KEY}`);
      ws.on("message", (d) => {
        try {
          events.push(JSON.parse(d.toString()));
        } catch {
          /* ignore non-JSON */
        }
      });
      await new Promise<void>((r) => ws.on("open", () => r()));
      // Transcript frames go only to the id's subscribers (#887); the id is
      // fixed here, so subscribe to it before the session starts.
      ws.send(JSON.stringify({ type: "subscribe_session", sessionId: liveSessionId }));
      for (let i = 0; i < 100 && !(boundServer as any).sessionSubscribers.has(liveSessionId); i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect((boundServer as any).sessionSubscribers.has(liveSessionId)).toBe(true);

      // Include a real user response_item — session_meta alone is filtered out
      // when normalizing Codex lines to the Claude shape mobile understands.
      const now = new Date();
      const dateDir = join(
        codexRoot,
        String(now.getFullYear()),
        String(now.getMonth() + 1).padStart(2, "0"),
        String(now.getDate()).padStart(2, "0"),
      );
      mkdirSync(dateDir, { recursive: true });
      writeFileSync(
        join(dateDir, `rollout-2026-01-01T00-00-00-${codexSessionId}.jsonl`),
        `${[
          JSON.stringify({
            timestamp: now.toISOString(),
            type: "session_meta",
            payload: {
              id: codexSessionId,
              session_id: codexSessionId,
              cwd: projectPath,
              timestamp: now.toISOString(),
            },
          }),
          JSON.stringify({
            timestamp: now.toISOString(),
            type: "response_item",
            payload: {
              type: "message",
              role: "user",
              content: [{ type: "input_text", text: "wire-test question" }],
            },
          }),
        ].join("\n")}\n`,
      );

      const startRes = await fetch(`${boundBaseUrl}/api/sessions/start`, {
        method: "POST",
        headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ path: "project", provider: "codex-cli" }),
      });
      expect(startRes.status).toBe(200);
      await waitForBoundFetchReady();

      // tryWire() runs synchronously during start: it replays chat-bearing
      // lines as Claude-shaped conversation_event frames and broadcasts
      // session_update carrying the freshly-bound conversation id.
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        const gotEvent = events.some(
          (e) => e.type === "conversation_event" && e.sessionId === liveSessionId,
        );
        const gotUpdate = events.some(
          (e) => e.type === "session_update" && e.session?.boundConversationId === codexSessionId,
        );
        if (gotEvent && gotUpdate) break;
        await new Promise((r) => setTimeout(r, 50));
      }

      const chatEvent = events.find(
        (e) => e.type === "conversation_event" && e.sessionId === liveSessionId,
      );
      expect(chatEvent).toBeTruthy();
      const parsedLine = JSON.parse(chatEvent.line);
      expect(parsedLine.type).toBe("user");
      expect(parsedLine.message.content[0].text).toBe("wire-test question");
      expect(
        events.some(
          (e) => e.type === "session_update" && e.session?.boundConversationId === codexSessionId,
        ),
      ).toBe(true);

      ws.close();
      codexStartFreshSpy.mockRestore();
      vi.restoreAllMocks();
    });
  });

  describe("POST /api/sessions/:id/cancel", () => {
    it("returns 400 for nonexistent session", async () => {
      const res = await fetch(`${baseUrl}/api/sessions/nonexistent/cancel`, {
        method: "POST",
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      expect(res.status).toBe(400);
    });
  });

  describe("POST /api/sessions/:id/stop", () => {
    it("returns 404 for unknown session", async () => {
      const res = await fetch(`${baseUrl}/api/sessions/nonexistent-stop/stop`, {
        method: "POST",
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      expect(res.status).toBe(404);
      const body = await res.json();
      expect(body).toHaveProperty("error");
    });

    it("returns already_idle when session status is idle", async () => {
      const getSessionSpy = vi.spyOn(PTYManager.prototype, "getSession").mockReturnValueOnce({
        id: "idle-sess",
        status: "idle",
        projectPath: "/tmp",
        projectName: "test",
        branch: "",
        promptCount: 0,
        startedAt: new Date(),
        completedAt: new Date(),
        lastOutput: "",
      } as any);

      const res = await fetch(`${baseUrl}/api/sessions/idle-sess/stop`, {
        method: "POST",
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toEqual({ status: "already_idle", sessionId: "idle-sess" });

      getSessionSpy.mockRestore();
    });

    it("streams stopping→stopped for a running session", async () => {
      const sessionId = "running-sess-stop";

      const getSessionSpy = vi.spyOn(PTYManager.prototype, "getSession").mockReturnValueOnce({
        id: sessionId,
        status: "running",
        projectPath: "/tmp",
        projectName: "test",
        branch: "",
        promptCount: 0,
        startedAt: new Date(),
        completedAt: null,
        lastOutput: "",
      } as any);

      const holdSpy = vi.spyOn(PTYManager.prototype, "putOnHold").mockImplementationOnce(() => {
        setImmediate(() => {
          (server as any).sessionStatusBus.emit(`status:${sessionId}`, "idle");
        });
      });

      const info = vi.spyOn((server as any).log, "info");

      const res = await fetch(`${baseUrl}/api/sessions/${sessionId}/stop`, {
        method: "POST",
        headers: { Authorization: `Bearer ${API_KEY}` },
      });

      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("ndjson");
      // The stop is on record with the state it landed on, not only as an http line.
      expect(info).toHaveBeenCalledWith(
        expect.stringContaining(sessionId),
        expect.objectContaining({
          event: "session.stop_request",
          sessionId,
          signal: "SIGINT",
          status: "running",
        }),
      );
      info.mockRestore();

      const text = await res.text();
      const lines = text
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l));
      expect(lines[0]).toEqual({ event: "stopping", sessionId });
      expect(lines[1]).toEqual({ event: "stopped", sessionId });
      expect(holdSpy).toHaveBeenCalledWith(sessionId, "SIGINT", "stop-api");

      holdSpy.mockRestore();
      getSessionSpy.mockRestore();
    });

    // Empty unused starts (mobile discard-on-back) must vanish, not sit in
    // History as an idle stub whose conversation 404s. A session with prompts
    // or a cache row keeps today's hold.
    describe("empty unused sessions are forgotten", () => {
      const auth = { Authorization: `Bearer ${API_KEY}` };

      afterEach(() => {
        vi.restoreAllMocks();
      });

      function liveSession(over: Record<string, unknown> = {}) {
        return {
          id: "empty-stop-sess",
          status: "waiting_input",
          projectPath: "/tmp",
          projectName: "test",
          branch: "",
          promptCount: 0,
          startedAt: new Date(),
          completedAt: null,
          lastOutput: "",
          ...over,
        } as any;
      }

      function seedManaged(session: { id: string } & Record<string, unknown>): void {
        (server as any).sessionStore.addManaged({ ...session });
        (server as any).registryBoot.recordSessionSpawn(session);
        (server as any).selfPtyEndedAt.set(session.id, Date.now());
        (server as any).contendedSessions.add(session.id);
      }

      function mockRunner(session: { id: string }, runner: "claude" | "codex" | "copilot") {
        const proto =
          runner === "copilot"
            ? CopilotPtyRunner.prototype
            : runner === "codex"
              ? CodexPtyRunner.prototype
              : PTYManager.prototype;
        vi.spyOn(proto, "hasSession").mockReturnValue(true);
        vi.spyOn(proto, "getSession").mockReturnValue(session as any);
        return vi.spyOn(proto, "putOnHold").mockImplementation(() => {
          (server as any).sessionStore.updateManaged(session.id, {
            status: "idle",
            completedAt: new Date(),
          });
          setImmediate(() => {
            (server as any).sessionStatusBus.emit(`status:${session.id}`, "idle");
          });
        });
      }

      function seedCacheRow(id: string): void {
        const cache = (server as any).cache as ConversationCache;
        cache.upsertFromScannerMeta([
          {
            id,
            sessionId: id,
            filePath: join(cacheDir, `${id}.jsonl`),
            projectPath: "/tmp",
            projectName: "test",
            title: "test",
            model: null,
            account: null,
            gitBranch: null,
            messageCount: 1,
            timestamp: "2026-08-17T00:00:00.000Z",
            firstMessage: null,
            lastMessage: null,
            preview: "hello",
          },
        ] as any);
      }

      it("retains Copilot on stop even when only raw input was used", async () => {
        const session = liveSession({ provider: "copilot", status: "running" });
        seedManaged(session);
        mockRunner(session, "copilot");
        const res = await postStop(session.id);
        await res.text();
        expect(res.status).toBe(200);
        expect((server as any).sessionStore.getManaged(session.id)).toMatchObject({
          provider: "copilot",
          status: "idle",
        });
        expect((server as any).managedSessionsRepo.get(session.id)).not.toBeNull();
      });

      async function postStop(sessionId: string): Promise<Response> {
        return fetch(`${baseUrl}/api/sessions/${sessionId}/stop`, {
          method: "POST",
          headers: auth,
        });
      }

      async function expectForgotten(sessionId: string): Promise<void> {
        expect((server as any).sessionStore.getManaged(sessionId)).toBeNull();
        expect((server as any).managedSessionsRepo?.get(sessionId) ?? null).toBeNull();
        expect((server as any).selfPtyEndedAt.has(sessionId)).toBe(false);
        expect((server as any).contendedSessions.has(sessionId)).toBe(false);

        const listRes = await fetch(`${baseUrl}/api/sessions`, { headers: auth });
        expect(listRes.status).toBe(200);
        const list = (await listRes.json()) as Array<{ id: string }>;
        expect(list.find((s) => s.id === sessionId)).toBeUndefined();

        const getRes = await fetch(`${baseUrl}/api/sessions/${sessionId}`, { headers: auth });
        expect(getRes.status).toBe(404);
      }

      async function expectHeld(
        sessionId: string,
        holdSpy: { mock: { calls: unknown[] } },
      ): Promise<void> {
        expect(holdSpy.mock.calls.length).toBeGreaterThan(0);
        expect((server as any).sessionStore.getManaged(sessionId)).not.toBeNull();
        expect((server as any).managedSessionsRepo?.get(sessionId) ?? null).not.toBeNull();

        const listRes = await fetch(`${baseUrl}/api/sessions`, { headers: auth });
        expect(listRes.status).toBe(200);
        const list = (await listRes.json()) as Array<{ id: string }>;
        expect(list.find((s) => s.id === sessionId)).toBeTruthy();

        const getRes = await fetch(`${baseUrl}/api/sessions/${sessionId}`, { headers: auth });
        expect(getRes.status).toBe(200);
      }

      it("forgets a Claude session with promptCount 0 and no cache row", async () => {
        const session = liveSession({ id: "claude-empty-stop", provider: "claude-code" });
        seedManaged(session);
        const holdSpy = mockRunner(session, "claude");

        const res = await postStop(session.id);
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toContain("ndjson");
        const lines = (await res.text())
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l));
        expect(lines[0]).toEqual({ event: "stopping", sessionId: session.id });
        expect(lines[1]).toEqual({ event: "stopped", sessionId: session.id });
        expect(holdSpy).toHaveBeenCalledWith(session.id, "SIGINT", "stop-api");

        await expectForgotten(session.id);
      });

      it("forgets a Codex session with promptCount 0 and no cache row", async () => {
        const session = liveSession({ id: "codex-empty-stop", provider: "codex-cli" });
        seedManaged(session);
        const holdSpy = mockRunner(session, "codex");

        const res = await postStop(session.id);
        expect(res.status).toBe(200);
        expect(holdSpy).toHaveBeenCalledWith(session.id, "SIGINT", "stop-api");

        await expectForgotten(session.id);
      });

      it("holds a session with promptCount > 0 even if the cache has no row", async () => {
        const session = liveSession({
          id: "prompted-stop",
          provider: "claude-code",
          promptCount: 2,
        });
        seedManaged(session);
        const holdSpy = mockRunner(session, "claude");

        const res = await postStop(session.id);
        expect(res.status).toBe(200);
        const lines = (await res.text())
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l));
        expect(lines[0]).toEqual({ event: "stopping", sessionId: session.id });
        expect(lines[1]).toEqual({ event: "stopped", sessionId: session.id });

        await expectHeld(session.id, holdSpy);
      });

      it("holds a promptCount 0 session when the conversation cache has a row", async () => {
        const session = liveSession({ id: "cached-empty-stop", provider: "claude-code" });
        seedManaged(session);
        seedCacheRow(session.id);
        const holdSpy = mockRunner(session, "claude");

        const res = await postStop(session.id);
        expect(res.status).toBe(200);

        await expectHeld(session.id, holdSpy);
      });

      it("holds a Codex session whose bound rollout is in the cache", async () => {
        const rolloutId = "codex-rollout-in-cache";
        const session = liveSession({
          id: "codex-placeholder-stop",
          provider: "codex-cli",
          boundConversationId: rolloutId,
        });
        seedManaged(session);
        seedCacheRow(rolloutId);
        const holdSpy = mockRunner(session, "codex");

        const res = await postStop(session.id);
        expect(res.status).toBe(200);

        await expectHeld(session.id, holdSpy);
      });
    });
  });

  describe("POST /api/sessions/:id/kill", () => {
    it("returns 404 for unknown session", async () => {
      const res = await fetch(`${baseUrl}/api/sessions/nonexistent-kill/kill`, {
        method: "POST",
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      expect(res.status).toBe(404);
    });

    it("returns already_idle when session status is idle", async () => {
      const getSessionSpy = vi.spyOn(PTYManager.prototype, "getSession").mockReturnValueOnce({
        id: "idle-sess-kill",
        status: "idle",
        projectPath: "/tmp",
        projectName: "test",
        branch: "",
        promptCount: 0,
        startedAt: new Date(),
        completedAt: new Date(),
        lastOutput: "",
      } as any);

      const res = await fetch(`${baseUrl}/api/sessions/idle-sess-kill/kill`, {
        method: "POST",
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toEqual({ status: "already_idle", sessionId: "idle-sess-kill" });

      getSessionSpy.mockRestore();
    });

    it("SIGKILLs a running session, unlike /stop's SIGINT", async () => {
      const sessionId = "running-sess-kill";

      const getSessionSpy = vi.spyOn(PTYManager.prototype, "getSession").mockReturnValueOnce({
        id: sessionId,
        status: "running",
        projectPath: "/tmp",
        projectName: "test",
        branch: "",
        promptCount: 0,
        startedAt: new Date(),
        completedAt: null,
        lastOutput: "",
      } as any);

      const holdSpy = vi.spyOn(PTYManager.prototype, "putOnHold").mockImplementationOnce(() => {
        setImmediate(() => {
          (server as any).sessionStatusBus.emit(`status:${sessionId}`, "idle");
        });
      });

      const res = await fetch(`${baseUrl}/api/sessions/${sessionId}/kill`, {
        method: "POST",
        headers: { Authorization: `Bearer ${API_KEY}` },
      });

      expect(res.status).toBe(200);
      const lines = (await res.text())
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l));
      expect(lines[0]).toEqual({ event: "stopping", sessionId });
      expect(lines[1]).toEqual({ event: "stopped", sessionId });
      expect(holdSpy).toHaveBeenCalledWith(sessionId, "SIGKILL", "kill-api");

      holdSpy.mockRestore();
      getSessionSpy.mockRestore();
    });
  });

  describe("POST /api/sessions/:id/stop?when=idle", () => {
    const SID = "rest-idle-sess";

    function liveSession(over: Record<string, unknown> = {}) {
      return {
        id: SID,
        status: "waiting_input",
        projectPath: "/tmp",
        projectName: "test",
        branch: "",
        promptCount: 0,
        startedAt: new Date(),
        completedAt: null,
        lastOutput: "",
        provider: "claude-code",
        ...over,
      } as any;
    }

    function mockRunner(session: { id: string; status?: string }) {
      vi.spyOn(PTYManager.prototype, "hasSession").mockReturnValue(true);
      vi.spyOn(PTYManager.prototype, "getSession").mockImplementation(() => session as any);
      return vi.spyOn(PTYManager.prototype, "putOnHold").mockImplementation(() => {
        session.status = "idle";
      });
    }

    async function postStopIdle(sessionId: string, ignoreWatchers = false): Promise<Response> {
      const qs = ignoreWatchers ? "when=idle&ignoreWatchers=true" : "when=idle";
      return fetch(`${baseUrl}/api/sessions/${sessionId}/stop?${qs}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
    }

    afterEach(() => {
      (server as any).holdWhenIdle.clear();
      (server as any).sessionSubscribers.delete(SID);
      vi.restoreAllMocks();
    });

    it("returns 404 for unknown session", async () => {
      const res = await postStopIdle("nonexistent-idle-sess");
      expect(res.status).toBe(404);
    });

    it("returns watchers_present and does not kill when someone is watching", async () => {
      const session = liveSession({ status: "waiting_input" });
      const holdSpy = mockRunner(session);
      (server as any).sessionSubscribers.set(
        SID,
        new Set([{ readyState: 1, OPEN: 1 } as unknown as WebSocket]),
      );

      const res = await postStopIdle(SID);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toEqual({ status: "watchers_present", watcherCount: 1, sessionId: SID });
      expect(holdSpy).not.toHaveBeenCalled();
    });

    it("kills immediately when already settled and no watchers", async () => {
      const session = liveSession({ status: "waiting_input" });
      const holdSpy = mockRunner(session);

      const res = await postStopIdle(SID);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toEqual({ status: "killed", sessionId: SID });
      expect(holdSpy).toHaveBeenCalledWith(SID, "SIGINT", "hold-when-idle");
    });

    it("arms the latch when still running, and fires on the next idle transition", async () => {
      const session = liveSession({ status: "running" });
      const holdSpy = mockRunner(session);

      const res = await postStopIdle(SID);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toEqual({ status: "armed", sessionId: SID });
      expect(holdSpy).not.toHaveBeenCalled();
      expect((server as any).holdWhenIdle.has(SID)).toBe(true);

      (server as any).maybeFireHoldWhenIdle({ id: SID, status: "waiting_input" });
      expect(holdSpy).toHaveBeenCalledWith(SID, "SIGINT", "hold-when-idle");
    });

    it("ignoreWatchers bypasses the upfront watcher block", async () => {
      const session = liveSession({ status: "waiting_input" });
      const holdSpy = mockRunner(session);
      (server as any).sessionSubscribers.set(
        SID,
        new Set([{ readyState: 1, OPEN: 1 } as unknown as WebSocket]),
      );

      const res = await postStopIdle(SID, true);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toEqual({ status: "killed", sessionId: SID });
      expect(holdSpy).toHaveBeenCalledWith(SID, "SIGINT", "hold-when-idle");
    });

    it("ignoreWatchers also skips the fire-time and later-subscribe checks", async () => {
      const session = liveSession({ status: "running" });
      const holdSpy = mockRunner(session);

      const res = await postStopIdle(SID, true);
      expect(res.status).toBe(200);
      expect((server as any).holdWhenIdle.get(SID)).toEqual({
        ignoreWatchers: true,
        deleteAfter: false,
      });

      // A watcher subscribing while armed must NOT cancel an ignoreWatchers latch
      // (contrast with the default flow, covered under "hold_session when: waiting_input").
      const fakeWs = { readyState: 1, OPEN: 1 } as unknown as WebSocket;
      (server as any).addSessionSubscriber(SID, fakeWs);
      expect((server as any).holdWhenIdle.has(SID)).toBe(true);

      (server as any).maybeFireHoldWhenIdle({ id: SID, status: "waiting_input" });
      expect(holdSpy).toHaveBeenCalledWith(SID, "SIGINT", "hold-when-idle");
    });
  });

  describe("delete=true soft-deletes the cached conversation", () => {
    const SID = "delete-wiring-sess";

    function liveSession(over: Record<string, unknown> = {}) {
      return {
        id: SID,
        status: "waiting_input",
        projectPath: "/tmp",
        projectName: "test",
        branch: "",
        promptCount: 0,
        startedAt: new Date(),
        completedAt: null,
        lastOutput: "",
        provider: "claude-code",
        ...over,
      } as any;
    }

    function mockRunner(session: { id: string; status?: string }) {
      vi.spyOn(PTYManager.prototype, "hasSession").mockReturnValue(true);
      vi.spyOn(PTYManager.prototype, "getSession").mockImplementation(() => session as any);
      return vi.spyOn(PTYManager.prototype, "putOnHold").mockImplementation(() => {
        session.status = "idle";
        setImmediate(() => {
          (server as any).sessionStatusBus.emit(`status:${SID}`, "idle");
        });
      });
    }

    function seedConversation(id: string): void {
      const cache = (server as any).cache as ConversationCache;
      cache.upsertFromScannerMeta([
        {
          id,
          sessionId: id,
          filePath: join(cacheDir, `${id}.jsonl`),
          projectPath: "/tmp",
          projectName: "test",
          title: "test",
          model: null,
          account: null,
          gitBranch: null,
          messageCount: 1,
          timestamp: "2026-05-20T20:00:00.000Z",
          firstMessage: null,
          lastMessage: null,
          preview: "hi",
        },
      ] as any);
    }

    function isDeleted(id: string): boolean {
      const cache = (server as any).cache as ConversationCache;
      return !!cache.getMetaById(id)?.deletedAt;
    }

    afterEach(() => {
      (server as any).holdWhenIdle.clear();
      vi.restoreAllMocks();
    });

    it("/stop?delete=true deletes once the kill completes", async () => {
      const session = liveSession({ status: "waiting_input" });
      mockRunner(session);
      seedConversation(SID);
      expect(isDeleted(SID)).toBe(false);

      const res = await fetch(`${baseUrl}/api/sessions/${SID}/stop?delete=true`, {
        method: "POST",
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      expect(res.status).toBe(200);
      expect(isDeleted(SID)).toBe(true);
    });

    it("/stop?delete=true on an already-idle session deletes immediately", async () => {
      const session = liveSession({ status: "idle" });
      vi.spyOn(PTYManager.prototype, "getSession").mockImplementation(() => session as any);
      seedConversation(SID);

      const res = await fetch(`${baseUrl}/api/sessions/${SID}/stop?delete=true`, {
        method: "POST",
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toEqual({ status: "already_idle", sessionId: SID });
      expect(isDeleted(SID)).toBe(true);
    });

    it("/kill?delete=true deletes too", async () => {
      const session = liveSession({ status: "waiting_input" });
      mockRunner(session);
      seedConversation(SID);

      const res = await fetch(`${baseUrl}/api/sessions/${SID}/kill?delete=true`, {
        method: "POST",
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      expect(res.status).toBe(200);
      expect(isDeleted(SID)).toBe(true);
    });

    it("without delete=true, the conversation is untouched", async () => {
      const session = liveSession({ status: "waiting_input" });
      mockRunner(session);
      seedConversation(SID);

      const res = await fetch(`${baseUrl}/api/sessions/${SID}/stop`, {
        method: "POST",
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      expect(res.status).toBe(200);
      expect(isDeleted(SID)).toBe(false);
    });

    it("/stop?when=idle&delete=true only deletes once the latch actually fires", async () => {
      const session = liveSession({ status: "running" });
      mockRunner(session);
      seedConversation(SID);

      const res = await fetch(`${baseUrl}/api/sessions/${SID}/stop?when=idle&delete=true`, {
        method: "POST",
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toEqual({ status: "armed", sessionId: SID });
      expect(isDeleted(SID)).toBe(false);

      (server as any).maybeFireHoldWhenIdle({ id: SID, status: "waiting_input" });
      expect(isDeleted(SID)).toBe(true);
    });
  });

  describe("grace timer", () => {
    // Drive the private startGraceTimer directly with a short delay and spy on
    // the PTY/session accessors to assert it never holds a running session.
    const SID = "grace-sess";
    const mkSession = (status: string) =>
      ({
        id: SID,
        status,
        projectPath: "/tmp",
        projectName: "test",
        branch: "",
        promptCount: 0,
        startedAt: new Date(),
        completedAt: null,
        lastOutput: "",
      }) as any;

    // Unconditional teardown. These tests install fake timers and spy on
    // PTYManager.prototype, which is process-global; when a restore sits at the
    // end of the test body, one failed assertion skips it and leaves every
    // later test in this file running on fake timers against a spied
    // prototype. That turns a single real failure into a wall of unrelated
    // timeouts — the flake signature this file has been re-run for.
    afterEach(() => {
      const t = (server as any).ptyGraceTimers.get(SID);
      if (t) clearTimeout(t);
      (server as any).ptyGraceDeferCounts.delete(SID);
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    it("does NOT hold a running session before the defer cap, and re-arms the timer", () => {
      vi.useFakeTimers();
      vi.spyOn(PTYManager.prototype, "hasSession").mockReturnValue(true);
      vi.spyOn((server as any).sessionStore, "get").mockReturnValue(mkSession("running"));
      const holdSpy = vi.spyOn(PTYManager.prototype, "putOnHold").mockImplementation(() => {});
      const armSpy = vi.spyOn(server as any, "startGraceTimer");

      (server as any).startGraceTimer(SID, 10);
      // Fire twice — both below the cap, so it defers and re-arms without holding.
      vi.advanceTimersByTime(20);

      expect(holdSpy).not.toHaveBeenCalled();
      // re-armed: startGraceTimer called again (beyond the initial invocation)
      expect(armSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
      // defer count is tracked and still under the cap
      expect((server as any).ptyGraceDeferCounts.get(SID)).toBeLessThanOrEqual(GRACE_MAX_DEFERS);
    });

    it("holds a running session anyway once GRACE_MAX_DEFERS is exceeded", () => {
      vi.useFakeTimers();
      vi.spyOn(PTYManager.prototype, "hasSession").mockReturnValue(true);
      vi.spyOn((server as any).sessionStore, "get").mockReturnValue(mkSession("running"));
      const holdSpy = vi.spyOn(PTYManager.prototype, "putOnHold").mockImplementation(() => {});

      (server as any).startGraceTimer(SID, 10);
      // GRACE_MAX_DEFERS defers, then one more fire that exceeds the cap and holds.
      vi.advanceTimersByTime(10 * (GRACE_MAX_DEFERS + 1));

      expect(holdSpy).toHaveBeenCalledWith(SID, "SIGINT", "grace-hold");
      // count is cleared once it holds
      expect((server as any).ptyGraceDeferCounts.has(SID)).toBe(false);
    });

    it("holds a waiting_input session when the grace timer fires", () => {
      vi.useFakeTimers();
      vi.spyOn(PTYManager.prototype, "hasSession").mockReturnValue(true);
      vi.spyOn((server as any).sessionStore, "get").mockReturnValue(mkSession("waiting_input"));
      const holdSpy = vi.spyOn(PTYManager.prototype, "putOnHold").mockImplementation(() => {});

      (server as any).startGraceTimer(SID, 10);
      vi.advanceTimersByTime(10);

      expect(holdSpy).toHaveBeenCalledWith(SID, "SIGINT", "grace-hold");
    });
  });

  // The reconciler's verdicts are useless if they never reach a client. This
  // covers the overlay that carries them onto session responses.
  describe("withReconciledLifecycle", () => {
    const mkResp = (over: Record<string, unknown> = {}) =>
      ({
        id: "prev-run-sess",
        status: "idle",
        ptyAttached: false,
        lifecycle: "completed",
        lifecycleSource: "exit",
        ...over,
      }) as any;

    afterEach(() => (server as any).sessionVerdicts.clear());

    // The map holds the whole verdict, not just the lifecycle, so the reason
    // survives to GET /api/diagnostics/sessions.
    const setVerdict = (sessionId: string, lifecycle: string) =>
      (server as any).sessionVerdicts.set(sessionId, { sessionId, lifecycle, reason: "test" });

    it("applies a reconciled verdict to a session this run does not own", () => {
      setVerdict("prev-run-sess", "orphaned");

      const [out] = (server as any).withReconciledLifecycle([mkResp()]);

      expect(out.lifecycle).toBe("orphaned");
      expect(out.lifecycleSource).toBe("reconcile");
    });

    // A live session's own lifecycle is authoritative — a verdict from boot
    // must never override what this run currently observes.
    it("never overrides a session whose PTY is attached here", () => {
      setVerdict("prev-run-sess", "orphaned");

      const [out] = (server as any).withReconciledLifecycle([
        mkResp({ ptyAttached: true, lifecycle: "attached", lifecycleSource: "spawn" }),
      ]);

      expect(out.lifecycle).toBe("attached");
      expect(out.lifecycleSource).toBe("spawn");
    });

    // A boot verdict of "no process" was true when it was made. A live outside
    // process on the row proves it stale, and discovery's own `detached` stands.
    it("does not stamp a no-process verdict onto a live external row", () => {
      setVerdict("prev-run-sess", "resumable");
      const input = mkResp({
        ownership: "external",
        processLiveness: "alive",
        lifecycle: "detached",
        lifecycleSource: "probe",
      });

      const [out] = (server as any).withReconciledLifecycle([input]);

      expect(out.lifecycle).toBe("detached");
      expect(out.lifecycleSource).toBe("probe");
    });

    it("still applies a process-bearing verdict to an external row", () => {
      setVerdict("prev-run-sess", "orphaned");

      const [out] = (server as any).withReconciledLifecycle([
        mkResp({ ownership: "external", processLiveness: "alive", lifecycle: "detached" }),
      ]);

      expect(out.lifecycle).toBe("orphaned");
    });

    it("leaves sessions with no verdict untouched", () => {
      const input = mkResp();
      const [out] = (server as any).withReconciledLifecycle([input]);
      expect(out).toBe(input);
    });
  });

  // The registry records this token so the boot reconciler can reject a
  // recycled pid: it must be a string genuinely present in the spawned
  // process's argv, or the guard silently never matches.
  describe("spawnArgvToken", () => {
    const base = {
      id: "sess-abc",
      projectPath: "/work/repo",
      projectName: "repo",
      branch: "",
      status: "running",
      startedAt: new Date(),
      completedAt: null,
      promptCount: 0,
      lastOutput: "",
    };

    it("uses the session id for Claude — always in argv via --resume/--session-id", () => {
      const token = (server as any).registryBoot.spawnArgvToken({
        ...base,
        provider: "claude-code",
      });
      expect(token).toBe("sess-abc");
    });

    it("uses the rollout id for a bound Codex session — `codex resume <id>`", () => {
      const token = (server as any).registryBoot.spawnArgvToken({
        ...base,
        provider: "codex-cli",
        boundConversationId: "rollout-5",
      });
      expect(token).toBe("rollout-5");
    });

    // A fresh Codex spawn is `codex --cd <path> --no-alt-screen` — the local
    // placeholder id appears nowhere in argv, so matching on it would never hit.
    it("falls back to the project path for an unbound fresh Codex session", () => {
      const token = (server as any).registryBoot.spawnArgvToken({ ...base, provider: "codex-cli" });
      expect(token).toBe("/work/repo");
      expect(token).not.toBe("sess-abc");
    });
  });

  describe("idle reaper", () => {
    // The reaper is the resource bound that replaces kill-on-disconnect. Drive
    // reapIdleSessions() with an explicit `now` rather than the interval, so
    // these assert the eligibility rules and not the clock.
    const mkSession = (over: Record<string, unknown> = {}) =>
      ({
        id: "reap-sess",
        status: "waiting_input",
        projectPath: "/tmp",
        projectName: "test",
        branch: "",
        promptCount: 0,
        startedAt: new Date(0),
        completedAt: null,
        lastOutput: "",
        ...over,
      }) as any;

    // Reaping is off by default; the eligibility tests below run with it switched on.
    beforeEach(() => {
      (server as any).idleReapAfterMs = IDLE_REAP_AFTER_MS;
    });
    afterEach(() => {
      vi.restoreAllMocks();
      (server as any).idleReapAfterMs = 0;
    });

    it("reaps a settled session whose agent has been silent past the threshold", () => {
      vi.spyOn(PTYManager.prototype, "listSessions").mockReturnValue([mkSession()]);
      const holdSpy = vi.spyOn(PTYManager.prototype, "putOnHold").mockImplementation(() => {});

      const reaped = (server as any).reapIdleSessions(IDLE_REAP_AFTER_MS + 1);

      expect(holdSpy).toHaveBeenCalledWith("reap-sess", "SIGINT", "idle-reap");
      expect(reaped).toEqual(["reap-sess"]);
    });

    // The whole point of C1: a long-running turn is never interrupted, no
    // matter how old it is or whether anyone is watching.
    it("never reaps a running session, however long it has been running", () => {
      vi.spyOn(PTYManager.prototype, "listSessions").mockReturnValue([
        mkSession({ status: "running" }),
      ]);
      const holdSpy = vi.spyOn(PTYManager.prototype, "putOnHold").mockImplementation(() => {});

      const reaped = (server as any).reapIdleSessions(IDLE_REAP_AFTER_MS * 100);

      expect(holdSpy).not.toHaveBeenCalled();
      expect(reaped).toEqual([]);
    });

    it("does not reap a settled session that is still within the threshold", () => {
      vi.spyOn(PTYManager.prototype, "listSessions").mockReturnValue([mkSession()]);
      const holdSpy = vi.spyOn(PTYManager.prototype, "putOnHold").mockImplementation(() => {});

      const reaped = (server as any).reapIdleSessions(IDLE_REAP_AFTER_MS - 1);

      expect(holdSpy).not.toHaveBeenCalled();
      expect(reaped).toEqual([]);
    });

    it("never reaps when THREADBASE_IDLE_REAP_AFTER_MS is 0", () => {
      vi.spyOn(PTYManager.prototype, "listSessions").mockReturnValue([mkSession()]);
      const holdSpy = vi.spyOn(PTYManager.prototype, "putOnHold").mockImplementation(() => {});
      (server as any).idleReapAfterMs = 0;

      const reaped = (server as any).reapIdleSessions(IDLE_REAP_AFTER_MS * 100);

      expect(holdSpy).not.toHaveBeenCalled();
      expect(reaped).toEqual([]);
    });

    it("is off by default and only an explicit positive env value turns it on", () => {
      expect(resolveIdleReapAfterMs({})).toBe(0);
      expect(resolveIdleReapAfterMs({ THREADBASE_IDLE_REAP_AFTER_MS: "60000" })).toBe(60000);
      expect(resolveIdleReapAfterMs({ THREADBASE_IDLE_REAP_AFTER_MS: "0" })).toBe(0);
      expect(resolveIdleReapAfterMs({ THREADBASE_IDLE_REAP_AFTER_MS: "-5" })).toBe(0);
      expect(resolveIdleReapAfterMs({ THREADBASE_IDLE_REAP_AFTER_MS: "abc" })).toBe(0);
    });

    // Agent output — not user input — is what keeps a session alive. An agent
    // grinding through a long task with nobody watching must survive.
    it("treats recent agent output as activity", () => {
      vi.spyOn(PTYManager.prototype, "listSessions").mockReturnValue([mkSession()]);
      const holdSpy = vi.spyOn(PTYManager.prototype, "putOnHold").mockImplementation(() => {});
      const now = IDLE_REAP_AFTER_MS * 10;
      // Chunk arrived a moment ago, even though startedAt is ancient.
      (server as any).lastAgentChunkAt.set("reap-sess", now - 1000);

      const reaped = (server as any).reapIdleSessions(now);

      expect(holdSpy).not.toHaveBeenCalled();
      expect(reaped).toEqual([]);
      (server as any).lastAgentChunkAt.delete("reap-sess");
    });
  });

  describe("ptyGracePeriodMs = 0 disables auto-hold", () => {
    // Subscribe a real WS to a session id, close it, and inspect whether the
    // last-subscriber-disconnect path armed a grace timer. subscribe_session's
    // addSessionSubscriber runs regardless of hasSession (the hasSession check
    // only gates terminal_replay), so no live PTY is needed.
    const SID = "disable-grace-sess";
    const mkSession = (status: string) =>
      ({
        id: SID,
        status,
        projectPath: "/tmp",
        projectName: "test",
        branch: "",
        promptCount: 0,
        startedAt: new Date(),
        completedAt: null,
        lastOutput: "",
      }) as any;

    // Poll for a condition instead of sleeping a fixed interval: a WS message
    // round-trip has no fixed upper bound, so a flat 50 ms wait fails under
    // load (parallel test files on a busy machine).
    async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
      const deadline = Date.now() + timeoutMs;
      while (!cond()) {
        if (Date.now() > deadline) return;
        await new Promise((r) => setTimeout(r, 5));
      }
    }

    async function subscribeAndClose(srv: StreamerServer): Promise<void> {
      const ws = new WebSocket(`ws://localhost:${srv.port}/ws?key=${API_KEY}`);
      await new Promise<void>((r) => ws.on("open", () => r()));
      ws.send(JSON.stringify({ type: "subscribe_session", sessionId: SID }));
      // wait for the server to register the subscriber before we disconnect
      await waitFor(() => (srv as any).sessionSubscribers.has(SID));
      expect((srv as any).sessionSubscribers.has(SID)).toBe(true);
      ws.close();
      // wait for handleWsClose to run. It removes this ws from the session's
      // subscriber set (the set itself is left in place either way), so an
      // emptied set is the signal that the close path has completed —
      // regardless of whether a grace timer was armed.
      await waitFor(() => ((srv as any).sessionSubscribers.get(SID)?.size ?? 0) === 0);
    }

    it("does NOT arm a grace timer on disconnect when grace is 0", async () => {
      const p = await getRandomPort();
      const srv = new StreamerServer({
        ...HOST_ISOLATION,
        port: p,
        apiKey: API_KEY,
        localNoAuth: false,
        verbose: false,
        disableDb: true,
        cacheDir: mkdtempSync(join(tmpdir(), "threadbase-grace0-test-")),
        scanProfiles: FIXTURE_PROFILES,
        ptyGracePeriodMs: 0,
      });
      await srv.listen(p, { awaitReady: true });
      try {
        await subscribeAndClose(srv);
        expect((srv as any).ptyGraceTimers.has(SID)).toBe(false);
      } finally {
        await srv.close();
      }
    });

    // A socket closing is not a request to stop the agent — phones sleep, signal
    // drops, Wi-Fi hands off to cellular. This asserts the C1 inversion: even
    // with a positive grace period, an involuntary disconnect arms nothing. The
    // resource bound moved to the idle reaper (see "idle reaper" below).
    it("does NOT arm a grace timer on disconnect even when grace is positive", async () => {
      const p = await getRandomPort();
      const srv = new StreamerServer({
        ...HOST_ISOLATION,
        port: p,
        apiKey: API_KEY,
        localNoAuth: false,
        verbose: false,
        disableDb: true,
        cacheDir: mkdtempSync(join(tmpdir(), "threadbase-gracepos-test-")),
        scanProfiles: FIXTURE_PROFILES,
        ptyGracePeriodMs: 60_000,
      });
      await srv.listen(p, { awaitReady: true });
      try {
        await subscribeAndClose(srv);
        expect((srv as any).ptyGraceTimers.has(SID)).toBe(false);
      } finally {
        await srv.close();
      }
    });

    it("holds immediately on an explicit hold_session when grace is 0", async () => {
      const p = await getRandomPort();
      const srv = new StreamerServer({
        ...HOST_ISOLATION,
        port: p,
        apiKey: API_KEY,
        localNoAuth: false,
        verbose: false,
        disableDb: true,
        cacheDir: mkdtempSync(join(tmpdir(), "threadbase-hold0-test-")),
        scanProfiles: FIXTURE_PROFILES,
        ptyGracePeriodMs: 0,
      });
      await srv.listen(p, { awaitReady: true });
      const holdSpy = vi.spyOn(PTYManager.prototype, "putOnHold").mockImplementation(() => {});
      vi.spyOn(PTYManager.prototype, "hasSession").mockReturnValue(true);
      vi.spyOn((srv as any).sessionStore, "get").mockReturnValue(mkSession("waiting_input"));
      try {
        const ws = new WebSocket(`ws://localhost:${srv.port}/ws?key=${API_KEY}`);
        await new Promise<void>((r) => ws.on("open", () => r()));
        ws.send(JSON.stringify({ type: "hold_session", sessionId: SID }));
        await waitFor(() => holdSpy.mock.calls.length > 0);
        expect(holdSpy).toHaveBeenCalledWith(SID, "SIGINT", "grace-hold");
        ws.close();
      } finally {
        vi.restoreAllMocks();
        await srv.close();
      }
    });

    it("arms the full grace timer on hold_session instead of holding immediately", async () => {
      const p = await getRandomPort();
      const srv = new StreamerServer({
        ...HOST_ISOLATION,
        port: p,
        apiKey: API_KEY,
        localNoAuth: false,
        verbose: false,
        disableDb: true,
        cacheDir: mkdtempSync(join(tmpdir(), "threadbase-holdgrace-test-")),
        scanProfiles: FIXTURE_PROFILES,
        ptyGracePeriodMs: 60_000,
      });
      await srv.listen(p, { awaitReady: true });
      const holdSpy = vi.spyOn(PTYManager.prototype, "putOnHold").mockImplementation(() => {});
      try {
        const ws = new WebSocket(`ws://localhost:${srv.port}/ws?key=${API_KEY}`);
        await new Promise<void>((r) => ws.on("open", () => r()));
        ws.send(JSON.stringify({ type: "hold_session", sessionId: SID }));
        await waitFor(() => (srv as any).ptyGraceTimers.has(SID));
        expect(holdSpy).not.toHaveBeenCalled();
        const t = (srv as any).ptyGraceTimers.get(SID);
        if (t) clearTimeout(t);
        ws.close();
      } finally {
        vi.restoreAllMocks();
        await srv.close();
      }
    });
  });

  describe("hold_session when: waiting_input", () => {
    const SID = "hold-when-idle-sess";

    function liveSession(over: Record<string, unknown> = {}) {
      return {
        id: SID,
        status: "waiting_input",
        projectPath: "/tmp",
        projectName: "test",
        branch: "",
        promptCount: 0,
        startedAt: new Date(),
        completedAt: null,
        lastOutput: "",
        provider: "claude-code",
        ...over,
      } as any;
    }

    function seedManaged(session: { id: string } & Record<string, unknown>): void {
      (server as any).sessionStore.addManaged({ ...session });
      (server as any).registryBoot.recordSessionSpawn(session);
    }

    function mockRunner(
      session: { id: string; status?: string },
      runner: "claude" | "codex" | "copilot",
    ) {
      const proto =
        runner === "copilot"
          ? CopilotPtyRunner.prototype
          : runner === "codex"
            ? CodexPtyRunner.prototype
            : PTYManager.prototype;
      vi.spyOn(proto, "hasSession").mockReturnValue(true);
      vi.spyOn(proto, "getSession").mockImplementation(() => session as any);
      vi.spyOn(proto, "getOutputLines").mockResolvedValue([]);
      vi.spyOn(proto, "getInputHistory").mockReturnValue([]);
      return vi.spyOn(proto, "putOnHold").mockImplementation(() => {
        session.status = "idle";
        (server as any).sessionStore.updateManaged(session.id, {
          status: "idle",
          completedAt: new Date(),
        });
      });
    }

    async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
      const deadline = Date.now() + timeoutMs;
      while (!cond()) {
        if (Date.now() > deadline) return;
        await new Promise((r) => setTimeout(r, 5));
      }
    }

    async function openWs(): Promise<WebSocket> {
      const ws = new WebSocket(`ws://localhost:${server.port}/ws?key=${API_KEY}`);
      await new Promise<void>((r) => ws.on("open", () => r()));
      return ws;
    }

    // Waits for the first frame of `type` unicast back to this socket —
    // hold_session_result arrives alongside other traffic (terminal_replay,
    // permission replay), so a positional read would be flaky.
    function waitForFrame(ws: WebSocket, type: string, timeoutMs = 2000): Promise<any> {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`timed out waiting for ${type}`)),
          timeoutMs,
        );
        ws.on("message", (raw) => {
          const frame = JSON.parse(raw.toString());
          if (frame.type === type) {
            clearTimeout(timer);
            resolve(frame);
          }
        });
      });
    }

    function runnerOnStatusChange(
      provider: typeof CLAUDE_CODE_PROVIDER | typeof CODEX_CLI_PROVIDER,
    ) {
      const runners = (server as any).ptyManager.runners as Map<
        string,
        { onStatusChange?: (session: unknown) => void }
      >;
      return runners.get(provider)?.onStatusChange;
    }

    afterEach(() => {
      (server as any).holdWhenIdle.clear();
      vi.restoreAllMocks();
    });

    it("holds immediately when already waiting_input — no grace delay; empty unused is forgotten", async () => {
      const session = liveSession({ id: SID, status: "waiting_input", promptCount: 0 });
      seedManaged(session);
      const holdSpy = mockRunner(session, "claude");
      (server as any).sessionSubscribers.set(
        SID,
        new Set([{ readyState: 1, OPEN: 1 } as unknown as WebSocket]),
      );

      const ws = await openWs();
      const ackPromise = waitForFrame(ws, "hold_session_result");
      // Leave is explicit: a still-subscribed socket must not block this hold.
      ws.send(JSON.stringify({ type: "hold_session", sessionId: SID, when: "waiting_input" }));
      await waitFor(() => holdSpy.mock.calls.length > 0);

      expect(holdSpy).toHaveBeenCalledWith(SID, "SIGINT", "hold-when-idle");
      expect((server as any).ptyGraceTimers.has(SID)).toBe(false);
      expect((server as any).holdWhenIdle.has(SID)).toBe(false);
      expect((server as any).sessionStore.getManaged(SID)).toBeNull();
      // The ack fires on request-accepted, not on the PTY actually exiting —
      // a client navigating home on `ok` must not block on that async exit.
      await expect(ackPromise).resolves.toEqual({
        type: "hold_session_result",
        sessionId: SID,
        ok: true,
        applied: "held",
      });
      ws.close();
    });

    it("holds on the next running → waiting_input, not before", async () => {
      const session = liveSession({ id: SID, status: "running", promptCount: 1 });
      seedManaged(session);
      const holdSpy = mockRunner(session, "claude");

      const ws = await openWs();
      const ackPromise = waitForFrame(ws, "hold_session_result");
      ws.send(JSON.stringify({ type: "hold_session", sessionId: SID, when: "waiting_input" }));
      await waitFor(() => (server as any).holdWhenIdle.has(SID));
      expect(holdSpy).not.toHaveBeenCalled();
      // Armed, not held yet — the ack still reports ok:true so the client can
      // navigate away immediately; the actual hold fires later, unobserved.
      await expect(ackPromise).resolves.toEqual({
        type: "hold_session_result",
        sessionId: SID,
        ok: true,
        applied: "armed",
      });

      (server as any).maybeFireHoldWhenIdle({ id: SID, status: "waiting_input" });

      expect(holdSpy).toHaveBeenCalledWith(SID, "SIGINT", "hold-when-idle");
      expect((server as any).holdWhenIdle.has(SID)).toBe(false);
      ws.close();
    });

    it("cancels the latch when subscribe_session arrives before waiting_input", async () => {
      const session = liveSession({ id: SID, status: "running", promptCount: 1 });
      seedManaged(session);
      const holdSpy = mockRunner(session, "claude");

      const ws = await openWs();
      ws.send(JSON.stringify({ type: "hold_session", sessionId: SID, when: "waiting_input" }));
      await waitFor(() => (server as any).holdWhenIdle.has(SID));

      ws.send(JSON.stringify({ type: "subscribe_session", sessionId: SID }));
      await waitFor(() => !(server as any).holdWhenIdle.has(SID));

      (server as any).maybeFireHoldWhenIdle({ id: SID, status: "waiting_input" });
      expect(holdSpy).not.toHaveBeenCalled();
      expect((server as any).sessionStore.getManaged(SID)).not.toBeNull();
      ws.close();
    });

    it("cancels at the edge when a different OPEN subscriber is watching", async () => {
      const session = liveSession({ id: SID, status: "running", promptCount: 1 });
      seedManaged(session);
      const holdSpy = mockRunner(session, "claude");

      const ws = await openWs();
      ws.send(JSON.stringify({ type: "hold_session", sessionId: SID, when: "waiting_input" }));
      await waitFor(() => (server as any).holdWhenIdle.has(SID));
      ws.close();
      await waitFor(() => ((server as any).sessionSubscribers.get(SID)?.size ?? 0) === 0);

      (server as any).sessionSubscribers.set(
        SID,
        new Set([{ readyState: 1, OPEN: 1 } as unknown as WebSocket]),
      );
      (server as any).maybeFireHoldWhenIdle({ id: SID, status: "waiting_input" });

      expect(holdSpy).not.toHaveBeenCalled();
      expect((server as any).holdWhenIdle.has(SID)).toBe(false);
      expect((server as any).sessionStore.getManaged(SID)).not.toBeNull();
    });

    it("clears the latch and arms grace when a bare hold_session follows", async () => {
      const session = liveSession({ id: SID, status: "running", promptCount: 1 });
      seedManaged(session);
      mockRunner(session, "claude");

      const ws = await openWs();
      ws.send(JSON.stringify({ type: "hold_session", sessionId: SID, when: "waiting_input" }));
      await waitFor(() => (server as any).holdWhenIdle.has(SID));

      ws.send(JSON.stringify({ type: "hold_session", sessionId: SID }));
      await waitFor(() => (server as any).ptyGraceTimers.has(SID));

      expect((server as any).holdWhenIdle.has(SID)).toBe(false);
      const t = (server as any).ptyGraceTimers.get(SID);
      if (t) clearTimeout(t);
      ws.close();
    });

    it("clears grace and arms the latch when when: waiting_input follows a bare hold_session", async () => {
      const session = liveSession({ id: SID, status: "running", promptCount: 1 });
      seedManaged(session);
      mockRunner(session, "claude");

      const ws = await openWs();
      ws.send(JSON.stringify({ type: "hold_session", sessionId: SID }));
      await waitFor(() => (server as any).ptyGraceTimers.has(SID));

      ws.send(JSON.stringify({ type: "hold_session", sessionId: SID, when: "waiting_input" }));
      await waitFor(() => (server as any).holdWhenIdle.has(SID));

      expect((server as any).ptyGraceTimers.has(SID)).toBe(false);
      ws.close();
    });

    it("ignores an unknown when — no hold, no grace", async () => {
      const session = liveSession({ id: SID, status: "waiting_input" });
      seedManaged(session);
      const holdSpy = mockRunner(session, "claude");
      const warn = vi.spyOn((server as any).log, "warn");

      const ws = await openWs();
      const ackPromise = waitForFrame(ws, "hold_session_result");
      ws.send(JSON.stringify({ type: "hold_session", sessionId: SID, when: "soon" }));
      await waitFor(() => warn.mock.calls.length > 0);

      expect(holdSpy).not.toHaveBeenCalled();
      expect((server as any).ptyGraceTimers.has(SID)).toBe(false);
      expect((server as any).holdWhenIdle.has(SID)).toBe(false);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("hold_when_unknown"),
        expect.objectContaining({ event: "pty.hold_when_unknown", when: "soon" }),
      );
      await expect(ackPromise).resolves.toEqual({
        type: "hold_session_result",
        sessionId: SID,
        ok: false,
        reason: "unknown_when",
      });
      ws.close();
    });

    it("is a no-op for an unknown session id", async () => {
      const holdSpy = vi.spyOn(PTYManager.prototype, "putOnHold").mockImplementation(() => {});
      const ws = await openWs();
      const ackPromise = waitForFrame(ws, "hold_session_result");
      ws.send(
        JSON.stringify({
          type: "hold_session",
          sessionId: "does-not-exist",
          when: "waiting_input",
        }),
      );
      await new Promise((r) => setTimeout(r, 50));
      expect(holdSpy).not.toHaveBeenCalled();
      expect((server as any).holdWhenIdle.has("does-not-exist")).toBe(false);
      expect((server as any).ptyGraceTimers.has("does-not-exist")).toBe(false);
      await expect(ackPromise).resolves.toEqual({
        type: "hold_session_result",
        sessionId: "does-not-exist",
        ok: false,
        reason: "no_session",
      });
      ws.close();
    });

    it("does not hold the first boot waiting_input when the set is empty", () => {
      const holdSpy = vi.spyOn(PTYManager.prototype, "putOnHold").mockImplementation(() => {});
      expect((server as any).holdWhenIdle.size).toBe(0);
      (server as any).maybeFireHoldWhenIdle({ id: "boot-sess", status: "waiting_input" });
      expect(holdSpy).not.toHaveBeenCalled();
    });

    it("fires through onStatusChange for both Claude and Codex runners", () => {
      const fire = vi.spyOn(server as any, "maybeFireHoldWhenIdle");
      const session = {
        id: "funnel-sess",
        status: "waiting_input",
        projectPath: "/tmp",
        projectName: "test",
        branch: "",
        promptCount: 0,
        startedAt: new Date(),
        completedAt: null,
        lastOutput: "",
      };

      const claude = runnerOnStatusChange(CLAUDE_CODE_PROVIDER);
      const codex = runnerOnStatusChange(CODEX_CLI_PROVIDER);
      expect(claude).toEqual(expect.any(Function));
      expect(codex).toEqual(expect.any(Function));

      claude?.(session);
      expect(fire).toHaveBeenCalledWith(
        expect.objectContaining({ id: "funnel-sess", status: "waiting_input" }),
      );
      fire.mockClear();
      codex?.(session);
      expect(fire).toHaveBeenCalledWith(
        expect.objectContaining({ id: "funnel-sess", status: "waiting_input" }),
      );
    });
  });

  // What the onStatusChange mirror puts on the wire (docs/streamer-state-model.md
  // F-136, F-135, F-139): the session_update frame and GET /api/sessions/:id must
  // describe the transition the runner just reported, not an older store copy.
  describe("onStatusChange mirror on the wire", () => {
    const SID = "mirror-sess";
    const SPAWNED_AT = new Date("2026-09-25T10:00:00.000Z");
    const LATER = new Date("2026-09-25T10:05:00.000Z");
    const LIMIT = "You've hit your usage limit. or try again at Aug 8th, 2026 10:18 AM.";
    const PROVIDERS = [CLAUDE_CODE_PROVIDER, CODEX_CLI_PROVIDER] as const;

    function spawned(provider: string, over: Record<string, unknown> = {}) {
      return {
        id: SID,
        provider,
        status: "running",
        statusSource: "spawn",
        statusUpdatedAt: SPAWNED_AT,
        // GET /api/sessions/:id reports a missing project dir as a failureReason,
        // and "/tmp" does not exist on Windows.
        projectPath: tmpdir(),
        projectName: "test",
        branch: "",
        promptCount: 1,
        startedAt: SPAWNED_AT,
        completedAt: null,
        lastOutput: "",
        ...over,
      } as any;
    }

    function report(provider: string, over: Record<string, unknown>): void {
      const runners = (server as any).ptyManager.runners as Map<
        string,
        { onStatusChange?: (session: unknown) => void }
      >;
      runners.get(provider)?.onStatusChange?.(spawned(provider, over));
    }

    type Client = { ws: WebSocket; frames: any[] };
    async function connect(): Promise<Client> {
      const ws = new WebSocket(`ws://localhost:${server.port}/ws?key=${API_KEY}`);
      const frames: any[] = [];
      ws.on("message", (raw) => frames.push(JSON.parse(raw.toString())));
      await new Promise<void>((r) => ws.on("open", () => r()));
      return { ws, frames };
    }

    const updates = (c: Client) =>
      c.frames.filter((f) => f.type === "session_update" && f.session?.id === SID);

    async function nextUpdate(c: Client, count: number): Promise<any> {
      const deadline = Date.now() + 2000;
      while (updates(c).length < count && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 5));
      }
      const all = updates(c);
      expect(all).toHaveLength(count);
      return all[count - 1].session;
    }

    async function getSession(): Promise<any> {
      const res = await fetch(`${baseUrl}/api/sessions/${SID}`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      expect(res.status).toBe(200);
      return res.json();
    }

    afterEach(() => {
      (server as any).sessionStore.removeManaged(SID);
      vi.restoreAllMocks();
    });

    // G1: the runner stamps statusUpdatedAt on every transition; the store copy
    // must follow it instead of staying at the spawn time.
    for (const provider of PROVIDERS) {
      it(`advances statusUpdatedAt on a ${provider} running → waiting_input`, async () => {
        (server as any).sessionStore.addManaged(spawned(provider));
        const client = await connect();

        report(provider, {
          status: "waiting_input",
          statusSource: "turn-signal",
          statusUpdatedAt: LATER,
        });

        const frame = await nextUpdate(client, 1);
        expect(frame.status).toBe("waiting_input");
        expect(frame.statusUpdatedAt).toBe(LATER.toISOString());
        expect((await getSession()).statusUpdatedAt).toBe(LATER.toISOString());
        client.ws.close();
      });
    }

    // G2: every runner reports the exit before it forgets the session, so the
    // attached set still holds it. The frame announcing the exit must not.
    for (const provider of PROVIDERS) {
      it.each([
        ["a clean exit", { statusSource: "process-exit" }, "completed"],
        [
          "an exit with a failureReason",
          { statusSource: "process-exit", failureReason: "exited immediately (code 1)." },
          "failed",
        ],
        ["a hold", { statusSource: "shutdown" }, "resumable"],
      ])(
        `reports ${provider} %s as detached in the exit frame`,
        async (_label, over, lifecycle) => {
          (server as any).sessionStore.addManaged(spawned(provider, { status: "waiting_input" }));
          // The runner still lists the session while it reports the exit.
          vi.spyOn((server as any).ptyManager, "listSessions").mockReturnValue([{ id: SID }]);
          const client = await connect();

          report(provider, { status: "idle", completedAt: LATER, statusUpdatedAt: LATER, ...over });

          const frame = await nextUpdate(client, 1);
          expect(frame.status).toBe("idle");
          expect(frame.ptyAttached).toBe(false);
          expect(frame.lifecycle).toBe(lifecycle);
          client.ws.close();
        },
      );
    }

    // G3: a usage-limit reason recorded on a live Codex session is what blocks
    // it now, not its history. Once the runner clears it, the store follows.
    it("drops a cleared usage-limit failureReason, so a later clean exit reads completed", async () => {
      (server as any).sessionStore.addManaged(spawned(CODEX_CLI_PROVIDER));
      const client = await connect();

      report(CODEX_CLI_PROVIDER, { status: "waiting_input", failureReason: LIMIT });
      expect((await nextUpdate(client, 1)).failureReason).toBe(LIMIT);

      report(CODEX_CLI_PROVIDER, { status: "waiting_input" });
      expect((await nextUpdate(client, 2)).failureReason).toBeUndefined();
      expect((await getSession()).failureReason).toBeUndefined();

      report(CODEX_CLI_PROVIDER, {
        status: "idle",
        statusSource: "process-exit",
        completedAt: LATER,
      });
      const exit = await nextUpdate(client, 3);
      expect(exit.lifecycle).toBe("completed");
      expect(exit.failureReason).toBeUndefined();
      client.ws.close();
    });

    it("stays failed when the session exits with the limit screen still up", async () => {
      (server as any).sessionStore.addManaged(spawned(CODEX_CLI_PROVIDER));
      const client = await connect();

      report(CODEX_CLI_PROVIDER, { status: "waiting_input", failureReason: LIMIT });
      report(CODEX_CLI_PROVIDER, {
        status: "idle",
        statusSource: "process-exit",
        completedAt: LATER,
        failureReason: LIMIT,
      });
      const exit = await nextUpdate(client, 2);
      expect(exit.lifecycle).toBe("failed");
      expect(exit.failureReason).toBe(LIMIT);
      client.ws.close();
    });

    it("never blanks a failure recorded at exit on a later idle re-emit", async () => {
      (server as any).sessionStore.addManaged(spawned(CODEX_CLI_PROVIDER));
      const client = await connect();

      report(CODEX_CLI_PROVIDER, {
        status: "idle",
        statusSource: "process-exit",
        completedAt: LATER,
        failureReason: "Codex process exited immediately (code 1).",
      });
      report(CODEX_CLI_PROVIDER, {
        status: "idle",
        statusSource: "process-exit",
        completedAt: LATER,
      });
      const last = await nextUpdate(client, 2);
      expect(last.lifecycle).toBe("failed");
      expect(last.failureReason).toBe("Codex process exited immediately (code 1).");
      client.ws.close();
    });
  });

  describe("GET /api/sessions/:id/output", () => {
    it("returns empty output for an untracked session id", async () => {
      const res = await fetch(`${baseUrl}/api/sessions/nonexistent/output`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body).toEqual({ output: "" });
    });
  });

  // A retry must not submit the same prompt to the agent twice. The rate
  // limiter does not cover this: 500/min targets floods, and a genuine retry
  // (flaky network, double-tap, client resend on timeout) sits well inside it.
  describe("POST /api/sessions/:id/input idempotency", () => {
    const SID = "idem-sess";

    it("submits once and replays the result for a repeated key", async () => {
      vi.spyOn(PTYManager.prototype, "hasSession").mockReturnValue(true);
      const sendInput = vi.spyOn(PTYManager.prototype, "sendInput").mockReturnValue(1);
      try {
        const post = () =>
          fetch(`${baseUrl}/api/sessions/${SID}/input`, {
            method: "POST",
            headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
            body: JSON.stringify({ input: "hello", idempotencyKey: "retry-1" }),
          });

        const first = await post();
        const second = await post();

        expect(first.status).toBe(200);
        expect(second.status).toBe(200);
        expect(await second.json()).toEqual(await first.json());
        // The point: the agent saw the prompt exactly once.
        expect(sendInput).toHaveBeenCalledTimes(1);
      } finally {
        vi.restoreAllMocks();
      }
    });

    it("submits both when the keys differ", async () => {
      vi.spyOn(PTYManager.prototype, "hasSession").mockReturnValue(true);
      const sendInput = vi.spyOn(PTYManager.prototype, "sendInput").mockReturnValue(1);
      try {
        for (const key of ["a-1", "a-2"]) {
          await fetch(`${baseUrl}/api/sessions/${SID}-distinct/input`, {
            method: "POST",
            headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
            body: JSON.stringify({ input: "hello", idempotencyKey: key }),
          });
        }
        expect(sendInput).toHaveBeenCalledTimes(2);
      } finally {
        vi.restoreAllMocks();
      }
    });

    // Optional field — existing clients keep working with no retry protection.
    it("still accepts input with no key at all", async () => {
      vi.spyOn(PTYManager.prototype, "hasSession").mockReturnValue(true);
      const sendInput = vi.spyOn(PTYManager.prototype, "sendInput").mockReturnValue(1);
      try {
        const res = await fetch(`${baseUrl}/api/sessions/${SID}-nokey/input`, {
          method: "POST",
          headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
          body: JSON.stringify({ input: "hello" }),
        });
        expect(res.status).toBe(200);
        expect(sendInput).toHaveBeenCalledTimes(1);
      } finally {
        vi.restoreAllMocks();
      }
    });

    // A client sending a malformed key believes it has protection it lacks.
    it("rejects a malformed key rather than silently ignoring it", async () => {
      vi.spyOn(PTYManager.prototype, "hasSession").mockReturnValue(true);
      const sendInput = vi.spyOn(PTYManager.prototype, "sendInput").mockReturnValue(1);
      try {
        const res = await fetch(`${baseUrl}/api/sessions/${SID}-bad/input`, {
          method: "POST",
          headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
          body: JSON.stringify({ input: "hello", idempotencyKey: "" }),
        });
        expect(res.status).toBe(400);
        expect(sendInput).not.toHaveBeenCalled();
      } finally {
        vi.restoreAllMocks();
      }
    });

    // A transient failure must stay retryable — recording it would replay a
    // temporary error as a permanent one.
    it("does not record a failed write", async () => {
      vi.spyOn(PTYManager.prototype, "hasSession").mockReturnValue(true);
      const sendInput = vi.spyOn(PTYManager.prototype, "sendInput").mockImplementation(() => {
        throw new Error("Session not found: x");
      });
      try {
        const post = () =>
          fetch(`${baseUrl}/api/sessions/${SID}-fail/input`, {
            method: "POST",
            headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
            body: JSON.stringify({ input: "hello", idempotencyKey: "fail-1" }),
          });

        expect((await post()).status).toBe(400);
        expect((await post()).status).toBe(400);
        // Retried for real, not replayed from the cache.
        expect(sendInput).toHaveBeenCalledTimes(2);
      } finally {
        vi.restoreAllMocks();
      }
    });
  });

  // Clients need this to hide actions a provider cannot perform. Before it, the
  // only capability signal reaching a client was a 501 — a failed action rather
  // than an absent button.
  describe("GET /api/providers", () => {
    it("reports capabilities and compatibility for every provider", async () => {
      const res = await fetch(`${baseUrl}/api/providers`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.providers.map((p: { name: string }) => p.name).sort()).toEqual([
        "claude-code",
        "codex-cli",
        "copilot",
        "cursor",
      ]);

      for (const p of body.providers) {
        expect(typeof p.available).toBe("boolean");
        expect(p).toHaveProperty("version");
        expect(p).toHaveProperty("verifiedAgainst");
        expect(Array.isArray(p.warnings)).toBe(true);
        // Capabilities are structural, so they are reported even when the CLI
        // is missing — a client still needs to know what the provider would do.
        expect(p.capabilities).toMatchObject({
          freshSessionId: expect.any(String),
          resume: expect.any(String),
          liveControl: expect.any(Boolean),
        });
      }
    });

    // Which binary resolved is an implementation detail, and a resolved path
    // leaks the user's home layout.
    it("exposes no filesystem paths", async () => {
      const res = await fetch(`${baseUrl}/api/providers`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });

      expect(await res.text()).not.toMatch(/\/Users\/|\/home\/|C:\\\\/);
    });

    it("requires authentication", async () => {
      const res = await fetch(`${baseUrl}/api/providers`);
      expect(res.status).toBe(401);
    });
  });

  // Revoking a device previously meant rotating the shared API key, which
  // de-authenticated every other device at the same time.
  describe("device management (U10)", () => {
    it("lists paired devices without ever returning a credential", async () => {
      const res = await fetch(`${baseUrl}/api/devices`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.available).toBe(true);
      expect(Array.isArray(body.devices)).toBe(true);
      // A management surface has no reason to hand back a token or its hash.
      expect(JSON.stringify(body)).not.toMatch(/token|hash/i);
    });

    it("404s revoking a device that does not exist", async () => {
      const res = await fetch(`${baseUrl}/api/devices/no-such-device/revoke`, {
        method: "POST",
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      expect(res.status).toBe(404);
    });

    it("requires authentication", async () => {
      expect((await fetch(`${baseUrl}/api/devices`)).status).toBe(401);
    });
  });

  // Registration used to be a no-op returning { ok: true }: mobile registered,
  // got success, and nothing was stored — so nothing could ever be delivered.
  describe("push registration", () => {
    it("persists a registration and reports its health", async () => {
      const reg = await fetch(`${baseUrl}/api/push/register`, {
        method: "POST",
        headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ token: "ExponentPushToken[abc]", platform: "ios" }),
      });
      expect(reg.status).toBe(200);

      const health = await fetch(`${baseUrl}/api/push/health`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      const body = await health.json();

      expect(body.available).toBe(true);
      // "never-delivered" is the honest state: registered, nothing sent yet.
      expect(body.tokens[0]).toMatchObject({ platform: "ios", state: "never-delivered" });
    });

    // A push token is a delivery credential; a health endpoint has no reason
    // to echo one back.
    it("never returns the token itself", async () => {
      await fetch(`${baseUrl}/api/push/register`, {
        method: "POST",
        headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ token: "ExponentPushToken[secret-value]", platform: "android" }),
      });

      const res = await fetch(`${baseUrl}/api/push/health`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      expect(await res.text()).not.toContain("secret-value");
    });

    it.each([
      ["missing token", { platform: "ios" }],
      ["empty token", { token: "", platform: "ios" }],
      ["bad platform", { token: "t", platform: "windows" }],
      ["non-string serverId", { token: "t", platform: "ios", serverId: 7 }],
      ["empty serverId", { token: "t", platform: "ios", serverId: "" }],
      ["serverId with a path separator", { token: "t", platform: "ios", serverId: "a/b" }],
      ["oversized serverId", { token: "t", platform: "ios", serverId: "s".repeat(129) }],
    ])("rejects an invalid registration (%s)", async (_name, payload) => {
      const res = await fetch(`${baseUrl}/api/push/register`, {
        method: "POST",
        headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      expect(res.status).toBe(400);
    });

    it("accepts the client's own server id", async () => {
      const res = await fetch(`${baseUrl}/api/push/register`, {
        method: "POST",
        headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ token: "t-sid", platform: "ios", serverId: "srv_7xgq3m" }),
      });
      expect(res.status).toBe(200);
    });

    it("requires authentication", async () => {
      const res = await fetch(`${baseUrl}/api/push/health`);
      expect(res.status).toBe(401);
    });
  });

  // /api/search previously returned hasMore:false, offset:0 and total equal to
  // the truncated result count — all hardcoded, and all wrong once a query
  // matched more than `limit`.
  describe("GET /api/search", () => {
    it("reports real pagination fields and query timing", async () => {
      const res = await fetch(`${baseUrl}/api/search?q=test&limit=1`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body).toHaveProperty("hasMore");
      expect(body).toHaveProperty("total");
      expect(body).toHaveProperty("offset");
      expect(typeof body.tookMs).toBe("number");
      // total is the count BEFORE slicing, so it can exceed the page size.
      expect(body.total).toBeGreaterThanOrEqual(body.conversations.length);
    });

    // The adapter used to map each match through an explicit
    // { field, snippet } literal, silently dropping the scanner's highlight
    // ranges. Offsets are only useful if they index into the snippet we ship
    // alongside them, so assert that and not merely their presence.
    it("forwards body-hit highlight ranges that index into the snippet", async () => {
      const res = await fetch(`${baseUrl}/api/search?q=README`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      const body = await res.json();
      const match = body.conversations
        .flatMap((c: { matches: { field: string }[] }) => c.matches)
        .find((m: { field: string }) => m.field === "content");

      expect(match).toBeDefined();
      expect(match.highlights.length).toBeGreaterThan(0);
      const { start, end } = match.highlights[0];
      expect(match.snippet.slice(start, end).toLowerCase()).toContain("readme");
    });

    it("honours offset", async () => {
      const res = await fetch(`${baseUrl}/api/search?q=test&limit=5&offset=3`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      expect((await res.json()).offset).toBe(3);
    });

    // A mistyped filter must not silently return results for a query the
    // client did not mean.
    it.each([
      ["unknown provider", "q=test&provider=gpt-cli"],
      ["unparseable date", "q=test&since=last-tuesday"],
      ["inverted range", "q=test&since=2026-07-10T00:00:00Z&until=2026-07-01T00:00:00Z"],
    ])("rejects an invalid query (%s)", async (_name, qs) => {
      const res = await fetch(`${baseUrl}/api/search?${qs}`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBeTruthy();
    });

    it("still requires a query", async () => {
      const res = await fetch(`${baseUrl}/api/search`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      expect(res.status).toBe(400);
    });
  });

  // /healthz answers only "is the process up". When a session will not start,
  // this is what tells the user why — and it is designed to be pasted into a
  // bug report, so it must never carry secrets or home paths.
  describe("GET /api/diagnostics", () => {
    it("reports every subsystem with a stable remediation code", async () => {
      const res = await fetch(`${baseUrl}/api/diagnostics`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.contractVersion).toBe(1);
      expect(typeof body.generatedAt).toBe("string");
      expect(["ok", "degraded", "failed", "unknown"]).toContain(body.overall);

      const ids = body.checks.map((c: { id: string }) => c.id);
      expect(ids).toContain("streamer");
      expect(ids).toContain("cache");
      expect(ids).toContain("pty");

      for (const c of body.checks) {
        expect(typeof c.summary).toBe("string");
        expect(typeof c.remediation).toBe("string");
      }
    });

    it("leaks no home paths, usernames, or credentials", async () => {
      const res = await fetch(`${baseUrl}/api/diagnostics`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      const text = await res.text();

      expect(text).not.toContain(API_KEY);
      expect(text).not.toMatch(/\/Users\/[a-z]/i);
      expect(text).not.toMatch(/\/home\/[a-z]/i);
      expect(text).not.toMatch(/sk-ant-|ghp_/);
    });

    it("requires authentication", async () => {
      expect((await fetch(`${baseUrl}/api/diagnostics`)).status).toBe(401);
    });

    // The sandboxed ~/.claude/projects exists, so only a check that follows
    // CLAUDE_CONFIG_DIR to this missing dir can report it degraded.
    it("checks the history directory under CLAUDE_CONFIG_DIR", async () => {
      const orig = process.env.CLAUDE_CONFIG_DIR;
      process.env.CLAUDE_CONFIG_DIR = join(tmpdir(), "tb-no-such-claude-config-dir");
      try {
        const res = await fetch(`${baseUrl}/api/diagnostics`, {
          headers: { Authorization: `Bearer ${API_KEY}` },
        });
        const body = await res.json();
        const fs = body.checks.find((c: { id: string }) => c.id === "filesystem");
        expect(fs.status).toBe("degraded");
      } finally {
        if (orig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
        else process.env.CLAUDE_CONFIG_DIR = orig;
      }
    });
  });

  // Project ids cannot be reconstructed: a fresh scan invents new ones, breaking
  // every deep link and per-project setting that referenced the old ones.
  describe("backup export/restore (U11)", () => {
    const post = (body: unknown) =>
      fetch(`${baseUrl}/api/backup/restore`, {
        method: "POST",
        headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

    it("exports metadata with a manifest and no secrets", async () => {
      const res = await fetch(`${baseUrl}/api/backup/export`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.manifest.formatVersion).toBe(1);
      expect(body.manifest.includesSecrets).toBe(false);
      expect(Array.isArray(body.projects)).toBe(true);
      expect(JSON.stringify(body)).not.toContain(API_KEY);
    });

    // The default is a dry run: a restore that silently rewrites project
    // identity is one nobody can review.
    it("returns a plan without applying by default", async () => {
      const res = await post({
        archive: {
          manifest: {
            formatVersion: 1,
            createdAt: "2026-07-24T00:00:00.000Z",
            streamerVersion: "1.0.0",
            sourceHost: "other",
            includesSecrets: false,
            counts: { projects: 1 },
          },
          projects: [
            {
              id: "restored-1",
              path: "/restored/repo",
              name: "repo",
              createdAt: "2026-07-01T00:00:00.000Z",
              updatedAt: "2026-07-01T00:00:00.000Z",
            },
          ],
        },
      });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.applied).toBe(false);
      expect(body.summary.create).toBe(1);
    });

    it("rejects an unsupported format version rather than guessing", async () => {
      const res = await post({
        archive: { manifest: { formatVersion: 99 }, projects: [] },
      });
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe("UNSUPPORTED_VERSION");
    });

    it("rejects a malformed archive", async () => {
      expect((await post({ archive: "nonsense" })).status).toBe(400);
    });

    it("requires authentication", async () => {
      expect((await fetch(`${baseUrl}/api/backup/export`)).status).toBe(401);
    });
  });

  describe("GET /api/conversations", () => {
    it("returns paginated conversation list", async () => {
      const res = await fetch(`${baseUrl}/api/conversations?limit=10&offset=0`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body).toHaveProperty("conversations");
      expect(body).toHaveProperty("hasMore");
      expect(body).toHaveProperty("offset");
      expect(body).toHaveProperty("total");
      expect(Array.isArray(body.conversations)).toBe(true);
    });
  });

  describe("GET /api/search", () => {
    it("returns 400 when query is missing", async () => {
      const res = await fetch(`${baseUrl}/api/search`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      expect(res.status).toBe(400);
    });

    it("returns results for a query", async () => {
      const res = await fetch(`${baseUrl}/api/search?q=test`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body).toHaveProperty("conversations");
      expect(Array.isArray(body.conversations)).toBe(true);
    });
  });

  describe("CORS", () => {
    let prevCorsEnv: string | undefined;

    beforeAll(() => {
      // CORS is off by default; enable it so these assertions exercise the
      // allowed-origin path. Read once at middleware construction (per
      // beforeEach's `new StreamerServer`), so it must be set before this
      // describe block's tests run.
      prevCorsEnv = process.env.THREADBASE_ALLOW_BROWSER_CORS;
      process.env.THREADBASE_ALLOW_BROWSER_CORS = "true";
    });

    afterAll(() => {
      if (prevCorsEnv === undefined) delete process.env.THREADBASE_ALLOW_BROWSER_CORS;
      else process.env.THREADBASE_ALLOW_BROWSER_CORS = prevCorsEnv;
    });

    it("returns CORS headers for an allowed origin", async () => {
      const res = await fetch(`${baseUrl}/api/info`, {
        headers: {
          Authorization: `Bearer ${API_KEY}`,
          Origin: "http://localhost:8081",
        },
      });
      expect(res.headers.get("access-control-allow-origin")).toBe("http://localhost:8081");
    });

    it("returns no CORS headers for a disallowed origin", async () => {
      const res = await fetch(`${baseUrl}/api/info`, {
        headers: {
          Authorization: `Bearer ${API_KEY}`,
          Origin: "https://evil.example.com",
        },
      });
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
    });

    it("handles OPTIONS preflight from an allowed origin", async () => {
      const res = await fetch(`${baseUrl}/api/info`, {
        method: "OPTIONS",
        headers: { Origin: "http://localhost:8081" },
      });
      expect(res.status).toBe(204);
    });

    it("rejects OPTIONS preflight from a disallowed origin", async () => {
      const res = await fetch(`${baseUrl}/api/info`, {
        method: "OPTIONS",
        headers: { Origin: "https://evil.example.com" },
      });
      expect(res.status).toBe(403);
    });
  });

  describe("GET /api/sessions/recents", () => {
    it("returns 200 with sessions array and total field when authenticated", async () => {
      const res = await fetch(`${baseUrl}/api/sessions/recents`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body).toHaveProperty("sessions");
      expect(Array.isArray(body.sessions)).toBe(true);
      expect(body).toHaveProperty("total");
      expect(typeof body.total).toBe("number");
    });

    it("returns 401 without auth", async () => {
      const res = await fetch(`${baseUrl}/api/sessions/recents`);
      expect(res.status).toBe(401);
    });

    it("respects limit query param", async () => {
      const res = await fetch(`${baseUrl}/api/sessions/recents?limit=1`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.sessions.length).toBeLessThanOrEqual(1);
    });

    it("tags items with type=conversation so mobile can route taps correctly", async () => {
      // Warm the cache via /api/conversations so recents has data to return.
      await fetch(`${baseUrl}/api/conversations?refresh=1`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      const res = await fetch(`${baseUrl}/api/sessions/recents`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body.sessions.length).toBeGreaterThan(0);
      // Items come from ConversationCache, not SessionStore — must be flagged.
      for (const item of body.sessions) {
        expect(item.type).toBe("conversation");
      }
    });
  });

  describe("GET /api/projects/popular", () => {
    it("returns 200 with projects array and total", async () => {
      const res = await fetch(`${baseUrl}/api/projects/popular`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(Array.isArray(body.projects)).toBe(true);
      expect(typeof body.total).toBe("number");
    });

    it("returns 401 without auth", async () => {
      const res = await fetch(`${baseUrl}/api/projects/popular`);
      expect(res.status).toBe(401);
    });

    it("respects limit query param", async () => {
      const res = await fetch(`${baseUrl}/api/projects/popular?limit=5`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(body.projects.length).toBeLessThanOrEqual(5);
    });

    it("each project has path, name, sessionCount when projects are present", async () => {
      const res = await fetch(`${baseUrl}/api/projects/popular`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      const body = (await res.json()) as any;
      for (const p of body.projects) {
        expect(typeof p.path).toBe("string");
        expect(typeof p.name).toBe("string");
        expect(typeof p.sessionCount).toBe("number");
      }
    });
  });

  describe("GET /api/projects (retired)", () => {
    it("returns 410 Gone pointing at /api/projects/summary", async () => {
      const res = await fetch(`${baseUrl}/api/projects`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      expect(res.status).toBe(410);
      const body = (await res.json()) as any;
      expect(body.error).toContain("/api/projects/summary");
    });

    it("returns 410 with a query string too", async () => {
      const res = await fetch(`${baseUrl}/api/projects?limit=5`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      expect(res.status).toBe(410);
    });

    it("still returns 401 without auth", async () => {
      const res = await fetch(`${baseUrl}/api/projects`);
      expect(res.status).toBe(401);
    });
  });

  describe("GET /api/projects/summary", () => {
    it("returns the paginated project aggregate", async () => {
      const res = await fetch(`${baseUrl}/api/projects/summary?limit=5`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(Array.isArray(body.projects)).toBe(true);
      expect(typeof body.total).toBe("number");
      expect(body.offset).toBe(0);
      expect(typeof body.hasMore).toBe("boolean");
      for (const p of body.projects) {
        expect(typeof p.path).toBe("string");
        expect(typeof p.name).toBe("string");
        expect(typeof p.conversationCount).toBe("number");
        expect(new Date(p.lastActivity).toString()).not.toBe("Invalid Date");
      }
    });

    it("returns 401 without auth", async () => {
      const res = await fetch(`${baseUrl}/api/projects/summary`);
      expect(res.status).toBe(401);
    });
  });

  describe("404 handling", () => {
    it("returns 404 for unknown routes", async () => {
      const res = await fetch(`${baseUrl}/api/nonexistent`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      expect(res.status).toBe(404);
    });
  });

  describe("GET /api/conversations/:id cache tail fallback", () => {
    it("serves the cached tail with ?msg_limit=80 when the JSONL is gone", async () => {
      const missingId = "9eb354af-bbd5-4499-9ebe-084e9cc2c2dd";
      const ghostJsonl = join(cacheDir, `${missingId}.jsonl`); // path that does not exist
      const cache = ConversationCache.open(join(cacheDir, "cache.db"), 10);
      cache.updateFromLine(
        ghostJsonl,
        JSON.stringify({
          role: "user",
          timestamp: "2026-05-20T20:00:00.000Z",
          message: { content: [{ type: "text", text: "hello from the cache" }] },
        }),
      );
      cache.close();

      const res = await fetch(`${baseUrl}/api/conversations/${missingId}?msg_limit=80`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        meta: { id: string };
        messages: Array<{ role: string; text: string }>;
      };
      expect(body.meta.id).toBe(missingId);
      expect(body.messages.length).toBeGreaterThan(0);
      expect(body.messages[0].text).toContain("hello from the cache");
    });

    it("404s instead of serving tail rows that carry neither text nor content", async () => {
      const emptyId = "11112222-3333-4444-5555-666677778888";
      const ghostJsonl = join(cacheDir, `${emptyId}.jsonl`);
      const cache = ConversationCache.open(join(cacheDir, "cache.db"), 10);
      for (const timestamp of ["2026-05-20T20:00:00.000Z", "2026-05-20T20:00:01.000Z"]) {
        cache.updateFromLine(
          ghostJsonl,
          JSON.stringify({ role: "user", timestamp, message: { content: [] } }),
        );
      }
      expect(cache.getConversationTail(emptyId)?.messages).toHaveLength(2);
      cache.close();

      const res = await fetch(`${baseUrl}/api/conversations/${emptyId}?msg_limit=80`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });

      expect(res.status).toBe(404);
    });

    it("serves and paginates only renderable rows from a mixed cached tail", async () => {
      const mixedId = "99998888-7777-6666-5555-444433332222";
      const ghostJsonl = join(cacheDir, `${mixedId}.jsonl`);
      const cache = ConversationCache.open(join(cacheDir, "cache.db"), 10);
      cache.updateFromLine(
        ghostJsonl,
        JSON.stringify({
          role: "user",
          timestamp: "2026-05-20T20:00:00.000Z",
          message: { content: [] },
        }),
      );
      cache.updateFromLine(
        ghostJsonl,
        JSON.stringify({
          role: "user",
          timestamp: "2026-05-20T20:00:01.000Z",
          message: { content: [{ type: "text", text: "a real message" }] },
        }),
      );
      cache.close();

      const res = await fetch(`${baseUrl}/api/conversations/${mixedId}?msg_limit=80`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        messages: Array<{ text: string }>;
        message_pagination: { total: number; before_index: number };
      };
      expect(body.messages).toHaveLength(1);
      expect(body.messages[0].text).toContain("a real message");
      expect(body.message_pagination.total).toBe(1);
      expect(body.message_pagination.before_index).toBe(1);
    });

    it("prunes the ghost cache row when scanner + tail both come up empty", async () => {
      const ghostId = "deadbeef-1111-2222-3333-444455556666";
      const ghostJsonl = join(cacheDir, `${ghostId}.jsonl`); // no file, no tail data
      const cache = ConversationCache.open(join(cacheDir, "cache.db"), 10);
      cache.upsertFromScannerMeta([
        {
          id: ghostId,
          sessionId: ghostId,
          filePath: ghostJsonl,
          projectPath: "/no/such/project",
          projectName: "ghost",
          title: "ghost",
          model: null,
          account: null,
          gitBranch: null,
          messageCount: 0,
          timestamp: "2026-05-20T20:00:00.000Z",
          firstMessage: null,
          lastMessage: null,
          preview: null,
        },
      ] as any);
      expect(cache.hasConversation(ghostId)).toBe(true);
      cache.close();

      const res = await fetch(`${baseUrl}/api/conversations/${ghostId}?msg_limit=80`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      expect(res.status).toBe(404);

      // Reopen the cache and verify the row was pruned by the failing request.
      const reopened = ConversationCache.open(join(cacheDir, "cache.db"), 10);
      expect(reopened.hasConversation(ghostId)).toBe(false);
      reopened.close();
    });
  });

  describe("soft-deleted conversations are hidden from read paths", () => {
    function seedDeletedConversation(id: string): void {
      const jsonlPath = join(cacheDir, `${id}.jsonl`);
      const cache = ConversationCache.open(join(cacheDir, "cache.db"), 10);
      cache.upsertFromScannerMeta([
        {
          id,
          sessionId: id,
          filePath: jsonlPath,
          projectPath: "/some/project",
          projectName: "some-project",
          title: "some-project",
          model: null,
          account: null,
          gitBranch: null,
          messageCount: 1,
          timestamp: "2026-05-20T20:00:00.000Z",
          firstMessage: null,
          lastMessage: null,
          preview: "hi",
        },
      ] as any);
      expect(cache.softDeleteConversation(id)).toBe(true);
      cache.close();
    }

    it("GET /api/conversations/:id 404s even though the row (and file path) still exist", async () => {
      const id = "aaaa1111-bbbb-2222-cccc-333344445555";
      seedDeletedConversation(id);

      const res = await fetch(`${baseUrl}/api/conversations/${id}?msg_limit=80`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      expect(res.status).toBe(404);
    });

    it("GET /api/sessions/:id 404s via the conversation-cache fallback", async () => {
      const id = "aaaa2222-bbbb-3333-cccc-444455556666";
      seedDeletedConversation(id);

      const res = await fetch(`${baseUrl}/api/sessions/${id}`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      expect(res.status).toBe(404);
    });

    it("does not appear in GET /api/conversations", async () => {
      const id = "aaaa3333-bbbb-4444-cccc-555566667777";
      seedDeletedConversation(id);

      const res = await fetch(`${baseUrl}/api/conversations`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { conversations: Array<{ id: string }> };
      expect(body.conversations.find((c) => c.id === id)).toBeUndefined();
    });
  });

  describe("localNoAuth mode", () => {
    let localServer: StreamerServer;
    let localPort: number;

    beforeEach(async () => {
      localPort = await getRandomPort();
      localServer = new StreamerServer({
        ...HOST_ISOLATION,
        port: localPort,
        apiKey: API_KEY,
        localNoAuth: true,
        verbose: false,
        scanProfiles: FIXTURE_PROFILES,
      });
      await localServer.listen(localPort, { awaitReady: true });
      localPort = localServer.port;
    });

    afterEach(async () => {
      await localServer.close();
    });

    it("allows unauthenticated localhost requests", async () => {
      const res = await fetch(`http://localhost:${localPort}/api/info`);
      expect(res.status).toBe(200);
    });
  });

  // Regression tests for "Unhandled 'error' event" crashes (ECONNRESET from
  // peers RST'ing the TCP connection mid-handshake). The server must NOT
  // emit an unhandled 'error' that would crash the host process.
  describe("socket resilience", () => {
    it("survives a malformed HTTP request (clientError)", async () => {
      const net = await import("node:net");
      // Send obviously-broken raw bytes; the Node http parser emits
      // 'clientError'. We then verify the server is still serving.
      await new Promise<void>((resolve) => {
        const sock = net.createConnection({ port, host: "127.0.0.1" }, () => {
          sock.write("\x00\x01\x02 not http at all\r\n\r\n");
        });
        sock.on("close", () => resolve());
        sock.on("error", () => resolve());
        // Don't reject on timeout — the assertion below is what matters.
        // The clientError handler may keep the socket open until our 400
        // response fully flushes; that's fine, we just need the server
        // not to crash.
        setTimeout(() => {
          sock.destroy();
          resolve();
        }, 500);
      });
      const res = await fetch(`${baseUrl}/api/info`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      expect(res.status).toBe(200);
    });

    it("survives an aborted WebSocket upgrade handshake", async () => {
      const net = await import("node:net");
      await new Promise<void>((resolve, reject) => {
        const sock = net.createConnection({ port, host: "127.0.0.1" }, () => {
          // Start a WS upgrade then immediately destroy() with RST. This
          // is the exact race condition that caused the production crash:
          // the @hono/node-ws upgrade handler awaits app.request() while
          // the underlying socket dies under it.
          sock.write(
            "GET /ws?key=does_not_matter HTTP/1.1\r\n" +
              "Host: localhost\r\n" +
              "Upgrade: websocket\r\n" +
              "Connection: Upgrade\r\n" +
              "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
              "Sec-WebSocket-Version: 13\r\n\r\n",
          );
          sock.destroy();
        });
        sock.on("close", () => resolve());
        sock.on("error", () => resolve());
        setTimeout(() => reject(new Error("client socket never closed")), 2000);
      });
      // Give the server a tick to process the upgrade attempt.
      await new Promise((r) => setTimeout(r, 200));
      const res = await fetch(`${baseUrl}/api/info`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      expect(res.status).toBe(200);
    });
  });

  // Regression for the "resume shows a different last message" report: the
  // scanner memoizes its index + parsed conversations for the server's
  // lifetime, so a conversation that grew after the initial scan kept serving
  // a stale message_count / last_updated_at from GET /api/conversations/:id —
  // disagreeing with the list view and with what --resume actually replays.
  // findConversationByUuid now re-scans when the JSONL on disk is newer.
  describe("GET /api/conversations/:id stale-snapshot re-scan", () => {
    let growServer: StreamerServer;
    let growPort: number;
    let profileDir: string;
    let jsonlPath: string;
    const convId = "grow-session-1111";

    beforeEach(async () => {
      profileDir = mkdtempSync(join(tmpdir(), "threadbase-grow-profile-"));
      const projDir = join(profileDir, "projects", "-tmp-grow-project");
      mkdirSync(projDir, { recursive: true });
      jsonlPath = join(projDir, `${convId}.jsonl`);
      const line = (uuid: string, role: string, ts: string, text: string) =>
        `${JSON.stringify({
          type: role,
          uuid,
          timestamp: ts,
          sessionId: convId,
          slug: "grow-session",
          cwd: "/tmp/grow-project",
          message: { role, model: "claude-sonnet-4-6", content: [{ type: "text", text }] },
        })}\n`;
      writeFileSync(
        jsonlPath,
        line("g-u1", "user", "2026-06-05T08:00:00.000Z", "first message") +
          line("g-a1", "assistant", "2026-06-05T08:00:05.000Z", "first reply"),
      );

      growPort = await getRandomPort();
      growServer = new StreamerServer({
        ...HOST_ISOLATION,
        port: growPort,
        apiKey: API_KEY,
        localNoAuth: false,
        verbose: false,
        disableDb: true,
        cacheDir: mkdtempSync(join(tmpdir(), "threadbase-grow-cache-")),
        scanProfiles: [
          { id: "grow", label: "Grow", configDir: profileDir, enabled: true, emoji: "🌱" },
        ],
      });
      await growServer.listen(growPort, { awaitReady: true });
      growPort = growServer.port;
    });

    afterEach(async () => {
      await growServer.close();
    });

    it("reflects messages appended after the initial scan", async () => {
      const url = `http://localhost:${growPort}/api/conversations/${convId}?msg_limit=80`;
      const headers = { Authorization: `Bearer ${API_KEY}` };

      // Warm the scanner snapshot at 2 messages.
      const first = await fetch(url, { headers });
      expect(first.status).toBe(200);
      const firstBody = (await first.json()) as {
        meta: { message_count: number; last_updated_at: string };
        messages: Array<{ text: string }>;
      };
      expect(firstBody.messages.length).toBe(2);

      // Grow the conversation and push the mtime past the snapshot timestamp.
      const newLine = `${JSON.stringify({
        type: "assistant",
        uuid: "g-a2",
        timestamp: "2026-06-07T10:04:11.912Z",
        sessionId: convId,
        message: {
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [{ type: "text", text: "the real latest message" }],
        },
      })}\n`;
      appendFileSync(jsonlPath, newLine);
      const future = new Date("2026-06-07T10:04:12.000Z");
      utimesSync(jsonlPath, future, future);

      // Stale-while-revalidate (guard rails): the first re-fetch serves the
      // current snapshot and refreshes in the background, so the appended
      // message surfaces on a subsequent fetch once the refresh settles. The
      // refresh is TTL-throttled (REFRESH_TTL_MS = 2s), so the poll interval
      // must be long enough to cross that window. Poll until it lands — exactly
      // how a live client reconciles.
      let secondBody: {
        meta: { message_count: number; last_updated_at: string };
        messages: Array<{ text: string }>;
      } = { meta: { message_count: 2, last_updated_at: "" }, messages: [] };
      for (let attempt = 0; attempt < 24; attempt++) {
        const res = await fetch(url, { headers });
        expect(res.status).toBe(200);
        secondBody = await res.json();
        if (secondBody.messages.length === 3) break;
        await new Promise((r) => setTimeout(r, 150));
      }
      expect(secondBody.messages.length).toBe(3);
      expect(secondBody.messages.at(-1)?.text).toContain("the real latest message");
      expect(secondBody.meta.last_updated_at).toBe("2026-06-07T10:04:11.912Z");
    });
  });

  describe("GET /api/conversations/:id paged scanner reads", () => {
    let profileDir: string;
    const convId = "large-page-session-3333";

    beforeEach(() => {
      profileDir = mkdtempSync(join(tmpdir(), "threadbase-large-page-profile-"));
      const projDir = join(profileDir, "projects", "-tmp-large-page-project");
      mkdirSync(projDir, { recursive: true });
      const jsonlPath = join(projDir, `${convId}.jsonl`);
      const lines: string[] = [];
      for (let i = 0; i < 300; i++) {
        const role = i % 2 === 0 ? "user" : "assistant";
        lines.push(
          `${JSON.stringify({
            type: role,
            uuid: `lp-${i}`,
            timestamp: `2026-06-05T08:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(
              i % 60,
            ).padStart(2, "0")}.000Z`,
            sessionId: convId,
            slug: "large-page-session",
            cwd: "/tmp/large-page-project",
            message: {
              role,
              model: "claude-sonnet-4-6",
              content: [{ type: "text", text: `large page message ${i}` }],
            },
          })}\n`,
        );
      }
      writeFileSync(jsonlPath, lines.join(""));
    });

    async function fetchPageWithScannerPrototype(
      getConversationPage: unknown,
    ): Promise<{ text: string; body: any }> {
      const port = await getRandomPort();
      const pageServer = new StreamerServer({
        ...HOST_ISOLATION,
        port,
        apiKey: API_KEY,
        localNoAuth: false,
        verbose: false,
        disableDb: true,
        cacheDir: mkdtempSync(join(tmpdir(), "threadbase-large-page-cache-")),
        scanProfiles: [
          {
            id: "large-page",
            label: "Large Page",
            configDir: profileDir,
            enabled: true,
            emoji: "P",
          },
        ],
      });
      const proto = ConversationScanner.prototype as unknown as {
        getConversationPage?: unknown;
      };
      const original = proto.getConversationPage;
      proto.getConversationPage = getConversationPage;
      try {
        await pageServer.listen(port, { awaitReady: true });
        const res = await fetch(
          `http://localhost:${pageServer.port}/api/conversations/${convId}?msg_limit=37&before_index=211`,
          { headers: { Authorization: `Bearer ${API_KEY}` } },
        );
        expect(res.status).toBe(200);
        const text = await res.text();
        return { text, body: JSON.parse(text) };
      } finally {
        proto.getConversationPage = original;
        await pageServer.close();
      }
    }

    it("returns the same pagination and page bytes as the full-parse fallback", async () => {
      const proto = ConversationScanner.prototype as unknown as {
        getConversationPage?: unknown;
      };
      const paged = await fetchPageWithScannerPrototype(proto.getConversationPage);
      const fallback = await fetchPageWithScannerPrototype(undefined);

      expect(paged.body.message_pagination).toEqual(fallback.body.message_pagination);
      expect(Buffer.from(JSON.stringify(paged.body.messages))).toEqual(
        Buffer.from(JSON.stringify(fallback.body.messages)),
      );
      expect(paged.text).toBe(fallback.text);
    });
  });

  describe("GET /api/conversations/:id ETag / If-None-Match", () => {
    let etagServer: StreamerServer;
    let etagPort: number;
    let profileDir: string;
    let jsonlPath: string;
    let scannerDb: string;
    const convId = "etag-session-2222";

    beforeEach(async () => {
      profileDir = mkdtempSync(join(tmpdir(), "threadbase-etag-profile-"));
      scannerDb = join(profileDir, "scanner.db");
      process.env.TB_SCANNER_DB = scannerDb;
      const projDir = join(profileDir, "projects", "-tmp-etag-project");
      mkdirSync(projDir, { recursive: true });
      jsonlPath = join(projDir, `${convId}.jsonl`);
      const line = (uuid: string, role: string, ts: string, text: string) =>
        `${JSON.stringify({
          type: role,
          uuid,
          timestamp: ts,
          sessionId: convId,
          slug: "etag-session",
          cwd: "/tmp/etag-project",
          message: { role, model: "claude-sonnet-4-6", content: [{ type: "text", text }] },
        })}\n`;
      writeFileSync(
        jsonlPath,
        line("e-u1", "user", "2026-06-05T08:00:00.000Z", "first message") +
          line("e-a1", "assistant", "2026-06-05T08:00:05.000Z", "first reply"),
      );

      etagPort = await getRandomPort();
      etagServer = new StreamerServer({
        ...HOST_ISOLATION,
        port: etagPort,
        apiKey: API_KEY,
        localNoAuth: false,
        verbose: false,
        disableDb: true,
        cacheDir: mkdtempSync(join(tmpdir(), "threadbase-etag-cache-")),
        scanProfiles: [
          { id: "etag", label: "ETag", configDir: profileDir, enabled: true, emoji: "🏷️" },
        ],
      });
      await etagServer.listen(etagPort, { awaitReady: true });
      etagPort = etagServer.port;
    });

    afterEach(async () => {
      await etagServer.close();
      delete process.env.TB_SCANNER_DB;
      rmSync(scannerDb, { force: true });
    });

    const url = () => `http://localhost:${etagPort}/api/conversations/${convId}`;
    const auth = { Authorization: `Bearer ${API_KEY}` };

    it("returns an ETag header with the body on first fetch", async () => {
      const res = await fetch(url(), { headers: auth });
      expect(res.status).toBe(200);
      expect(res.headers.get("etag")).toMatch(/^"[0-9a-f]{16}"$/);
      // ETag must be readable cross-origin so the mobile fetch can store it.
      expect(res.headers.get("access-control-expose-headers")).toContain("ETag");
      const body = (await res.json()) as { messages: unknown[] };
      expect(body.messages.length).toBe(2);
    });

    it("returns 304 with empty body when If-None-Match matches", async () => {
      const first = await fetch(url(), { headers: auth });
      const etag = first.headers.get("etag");
      expect(etag).toBeTruthy();

      const second = await fetch(url(), {
        headers: { ...auth, "If-None-Match": etag as string },
      });
      expect(second.status).toBe(304);
      expect(second.headers.get("etag")).toBe(etag);
      expect(await second.text()).toBe("");
    });

    it("returns 200 with a new ETag after a message is appended", async () => {
      const first = await fetch(url(), { headers: auth });
      const etag = first.headers.get("etag") as string;

      const newLine = `${JSON.stringify({
        type: "assistant",
        uuid: "e-a2",
        timestamp: "2026-06-07T10:04:11.912Z",
        sessionId: convId,
        message: {
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [{ type: "text", text: "a brand new message" }],
        },
      })}\n`;
      appendFileSync(jsonlPath, newLine);
      const future = new Date("2026-06-07T10:04:12.000Z");
      utimesSync(jsonlPath, future, future);

      // Stale-while-revalidate: the first re-fetch still matches the old ETag
      // (304) and refreshes in the background; the new ETag + appended message
      // surface once the refresh settles. The refresh is TTL-throttled
      // (REFRESH_TTL_MS = 2s), so the poll interval crosses that window. Poll
      // with the client's stored ETag until it 200s with fresh content.
      let last: Response = first;
      let body: { messages: Array<{ text: string }> } = { messages: [] };
      for (let attempt = 0; attempt < 24; attempt++) {
        last = await fetch(url(), { headers: { ...auth, "If-None-Match": etag } });
        if (last.status === 200) {
          body = await last.json();
          if (body.messages.length === 3) break;
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      expect(last.status).toBe(200);
      expect(last.headers.get("etag")).not.toBe(etag);
      expect(body.messages.length).toBe(3);
      expect(body.messages.at(-1)?.text).toContain("a brand new message");
    });

    it("returns 200 (never 304) for a back-page request even with a matching If-None-Match", async () => {
      const first = await fetch(url(), { headers: auth });
      const etag = first.headers.get("etag") as string;

      const backPage = await fetch(`${url()}?msg_limit=1&before_index=1`, {
        headers: { ...auth, "If-None-Match": etag },
      });
      expect(backPage.status).toBe(200);
      const body = (await backPage.json()) as {
        messages: unknown[];
        message_pagination: { before_index: number; from_index: number };
      };
      expect(body.message_pagination.before_index).toBe(1);
      expect(body.messages.length).toBe(1);
    });

    it("returns 200 for a request without If-None-Match (old-client path)", async () => {
      const res = await fetch(url(), { headers: auth });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { messages: unknown[] };
      expect(body.messages.length).toBe(2);
    });
  });

  describe("GET /api/conversations?refresh=1 reconcile (Stage 3)", () => {
    let refreshServer: StreamerServer;
    let refreshPort: number;
    let profileDir: string;
    let projDir: string;
    let scannerDb: string;
    const auth = { Authorization: `Bearer ${API_KEY}` };

    const convLine = (convId: string, ts: string, text: string) =>
      `${JSON.stringify({
        type: "user",
        uuid: `u-${convId}-${ts}`,
        timestamp: ts,
        sessionId: convId,
        slug: convId,
        cwd: "/tmp/refresh-project",
        message: { role: "user", content: [{ type: "text", text }] },
      })}\n`;

    const writeConv = (convId: string, text: string) =>
      writeFileSync(
        join(projDir, `${convId}.jsonl`),
        convLine(convId, "2026-06-05T08:00:00.000Z", text),
      );

    const listConversations = async () => {
      const res = await fetch(`http://localhost:${refreshPort}/api/conversations?refresh=1`, {
        headers: auth,
      });
      expect(res.status).toBe(200);
      return (await res.json()) as {
        conversations: Array<{ id: string; preview?: string; messageCount: number }>;
      };
    };

    beforeEach(async () => {
      profileDir = mkdtempSync(join(tmpdir(), "threadbase-refresh-profile-"));
      scannerDb = join(profileDir, "scanner.db");
      process.env.TB_SCANNER_DB = scannerDb;
      projDir = join(profileDir, "projects", "-tmp-refresh-project");
      mkdirSync(projDir, { recursive: true });
      writeConv("refresh-a", "alpha");
      writeConv("refresh-b", "beta");

      refreshPort = await getRandomPort();
      refreshServer = new StreamerServer({
        ...HOST_ISOLATION,
        port: refreshPort,
        apiKey: API_KEY,
        localNoAuth: false,
        verbose: false,
        disableDb: true,
        cacheDir: mkdtempSync(join(tmpdir(), "threadbase-refresh-cache-")),
        scanProfiles: [
          { id: "refresh", label: "Refresh", configDir: profileDir, enabled: true, emoji: "🔄" },
        ],
        // Disable Codex scanning so the test doesn't pick up the real
        // ~/.codex/sessions history (the default codexRoots).
        codexRoots: [],
      });
      await refreshServer.listen(refreshPort, { awaitReady: true });
      refreshPort = refreshServer.port;
    });

    afterEach(async () => {
      await refreshServer.close();
      delete process.env.TB_SCANNER_DB;
      rmSync(profileDir, { recursive: true, force: true });
    });

    it("passes fullRescan:true to the scanner (bypasses the dir-mtime gate) on refresh=1", async () => {
      const scanSpy = vi.spyOn(ConversationScanner.prototype, "scan");
      await listConversations();
      // Some scan() ran with fullRescan:true — the explicit-refresh escape hatch.
      const sawFullRescan = scanSpy.mock.calls.some(
        (args) => (args[0] as { fullRescan?: boolean } | undefined)?.fullRescan === true,
      );
      expect(sawFullRescan).toBe(true);
      scanSpy.mockRestore();
    });

    it("passes an onProgress callback to the scanner on refresh=1 (live progress, not a dead bar)", async () => {
      // Capture scan options without invoking the real persistent engine — this
      // asserts the rescanForRefresh wiring (mechanism), not the scan itself, and
      // stays green on boxes where the nested better-sqlite3 binding is unbuilt.
      const scanOptions: Array<Record<string, unknown> | undefined> = [];
      vi.spyOn(ConversationScanner.prototype, "scan").mockImplementation(async function (
        this: ConversationScanner,
        options: unknown,
      ) {
        scanOptions.push(options as Record<string, unknown> | undefined);
        (options as { onProgress?: (s: number, t: number) => void } | undefined)?.onProgress?.(
          1,
          1,
        );
        return { conversations: [], total: 0, scanned: 0 } as never;
      } as never);

      const res = await fetch(`http://localhost:${refreshPort}/api/conversations?refresh=1`, {
        headers: auth,
      });
      expect(res.status).toBe(200);

      // The explicit-refresh scan (fullRescan:true) must carry an onProgress so
      // the client renders scan_progress instead of a frozen bar.
      const refreshScan = scanOptions.find(
        (o) => (o as { fullRescan?: boolean } | undefined)?.fullRescan === true,
      );
      expect(refreshScan).toBeDefined();
      expect(typeof (refreshScan as { onProgress?: unknown }).onProgress).toBe("function");

      vi.restoreAllMocks();
    });

    it("returns the full correct list on refresh=1 with nothing changed", async () => {
      const first = await listConversations();
      const firstIds = first.conversations.map((c) => c.id).sort();
      expect(firstIds).toEqual(["refresh-a", "refresh-b"]);

      // A second refresh with nothing changed on disk returns the identical list
      // (unchanged files are served from the reconciled cache, not reparsed —
      // the scanner's classify() skips them; proven in the scanner package).
      const second = await listConversations();
      expect(second.conversations.map((c) => c.id).sort()).toEqual(firstIds);
    });

    it("reflects an added conversation on the next refresh=1", async () => {
      const before = await listConversations();
      expect(before.conversations.map((c) => c.id).sort()).toEqual(["refresh-a", "refresh-b"]);

      writeConv("refresh-c", "gamma");
      const after = await listConversations();
      expect(after.conversations.map((c) => c.id).sort()).toEqual([
        "refresh-a",
        "refresh-b",
        "refresh-c",
      ]);
    });

    it("drops a removed conversation on the next refresh=1 (reconcile, not stale cache)", async () => {
      const before = await listConversations();
      expect(before.conversations.map((c) => c.id).sort()).toEqual(["refresh-a", "refresh-b"]);

      rmSync(join(projDir, "refresh-b.jsonl"));
      const after = await listConversations();
      expect(after.conversations.map((c) => c.id).sort()).toEqual(["refresh-a"]);
    });

    it("reflects a changed conversation's new content on the next refresh=1", async () => {
      await listConversations();

      // Rewrite refresh-a with different, longer content and bump its mtime.
      writeFileSync(
        join(projDir, "refresh-a.jsonl"),
        convLine("refresh-a", "2026-06-06T09:00:00.000Z", "alpha rewritten with new text"),
      );
      const future = new Date("2026-06-06T09:00:01.000Z");
      utimesSync(join(projDir, "refresh-a.jsonl"), future, future);

      const after = await listConversations();
      const a = after.conversations.find((c) => c.id === "refresh-a");
      expect(a?.preview).toContain("alpha rewritten");
    });
  });

  describe("GET /api/conversations auto-reconcile without refresh=1", () => {
    let autoServer: StreamerServer;
    let autoPort: number;
    let profileDir: string;
    let projDir: string;
    let scannerDb: string;
    const auth = { Authorization: `Bearer ${API_KEY}` };

    const convLine = (convId: string, ts: string, text: string) =>
      `${JSON.stringify({
        type: "user",
        uuid: `u-${convId}-${ts}`,
        timestamp: ts,
        sessionId: convId,
        slug: convId,
        cwd: "/tmp/auto-refresh-project",
        message: { role: "user", content: [{ type: "text", text }] },
      })}\n`;

    const writeConv = (convId: string, text: string, ts = "2026-06-05T08:00:00.000Z") =>
      writeFileSync(join(projDir, `${convId}.jsonl`), convLine(convId, ts, text));

    const listCached = async () => {
      const res = await fetch(`http://localhost:${autoPort}/api/conversations`, {
        headers: auth,
      });
      expect(res.status).toBe(200);
      return (await res.json()) as {
        conversations: Array<{ id: string; preview?: string; messageCount: number }>;
      };
    };

    const listForced = async () => {
      const res = await fetch(`http://localhost:${autoPort}/api/conversations?refresh=1`, {
        headers: auth,
      });
      expect(res.status).toBe(200);
      return (await res.json()) as {
        conversations: Array<{ id: string; preview?: string; messageCount: number }>;
      };
    };

    // The auto-reconcile is stale-while-revalidate: the first cached list after
    // a disk change serves stale and kicks a background rescan, so the fresh
    // data appears on a later poll rather than the triggering request. Poll
    // until the predicate holds (mirrors how the polling mobile client sees it).
    const listCachedUntil = async (
      pred: (r: { conversations: Array<{ id: string; preview?: string }> }) => boolean,
      timeoutMs = 4000,
    ) => {
      const deadline = Date.now() + timeoutMs;
      let last = await listCached();
      while (!pred(last)) {
        if (Date.now() > deadline) return last;
        await new Promise((r) => setTimeout(r, 50));
        last = await listCached();
      }
      return last;
    };

    beforeEach(async () => {
      profileDir = mkdtempSync(join(tmpdir(), "threadbase-auto-refresh-"));
      scannerDb = join(profileDir, "scanner.db");
      process.env.TB_SCANNER_DB = scannerDb;
      projDir = join(profileDir, "projects", "-tmp-auto-project");
      mkdirSync(projDir, { recursive: true });
      writeConv("auto-a", "alpha");
      writeConv("auto-b", "beta");

      autoPort = await getRandomPort();
      autoServer = new StreamerServer({
        port: autoPort,
        apiKey: API_KEY,
        localNoAuth: false,
        verbose: false,
        disableDb: true,
        cacheDir: mkdtempSync(join(tmpdir(), "threadbase-auto-cache-")),
        scanProfiles: [
          { id: "auto", label: "Auto", configDir: profileDir, enabled: true, emoji: "🔄" },
        ],
        codexRoots: [],
        // The scanner otherwise opens its own persistent SQLite index, which
        // needs a native better-sqlite3 build that is not guaranteed locally.
        scannerPersistent: false,
      });
      // getRandomPort() returns the ephemeral 0, so the real port has to be
      // read back after binding or every fetch below targets localhost:0.
      await autoServer.listen(autoPort, { awaitReady: true });
      autoPort = autoServer.port;
      // Seed cache + conversations_last_indexed_at via the explicit reconcile path.
      await listForced();
    });

    afterEach(async () => {
      await autoServer.close();
      delete process.env.TB_SCANNER_DB;
      rmSync(profileDir, { recursive: true, force: true });
    });

    it("surfaces a new JSONL under an existing project without ?refresh=1", async () => {
      const before = await listCached();
      expect(before.conversations.map((c) => c.id).sort()).toEqual(["auto-a", "auto-b"]);

      writeConv("auto-c", "gamma", "2026-06-07T10:00:00.000Z");
      // Child project dir mtime advances on add; parent root may not. Bump the
      // project dir past conversations_last_indexed_at so the freshness gate fires.
      const future = new Date(Date.now() + 60_000);
      utimesSync(projDir, future, future);

      // Background revalidation, so poll until the new conversation lands.
      const after = await listCachedUntil((r) => r.conversations.some((c) => c.id === "auto-c"));
      expect(after.conversations.map((c) => c.id).sort()).toEqual(["auto-a", "auto-b", "auto-c"]);
    });

    it("updates preview after external append when scannerStale is set (no ?refresh=1)", async () => {
      await listCached();

      writeFileSync(
        join(projDir, "auto-a.jsonl"),
        convLine("auto-a", "2026-06-07T11:00:00.000Z", "alpha continued externally"),
      );
      // Simulate directory-watcher dirty bit without waiting on chokidar.
      (autoServer as unknown as { scannerManager: ScannerManagerView }).scannerManager.stale = true;

      const after = await listCachedUntil((r) =>
        Boolean(r.conversations.find((c) => c.id === "auto-a")?.preview?.includes("externally")),
      );
      const a = after.conversations.find((c) => c.id === "auto-a");
      expect(a?.preview).toContain("alpha continued externally");
    });

    it("reconciles only the changed file, leaving the other conversation's snapshot intact", async () => {
      // The regression: a live session appending to its own transcript fired a
      // directory event ~6x/min, and honoring it meant a full-tree rescan. On
      // the non-persistent scanner this server runs, scan() clears
      // conversationLRU — so every OTHER conversation's parsed snapshot died
      // with it and its next full fetch re-parsed from disk (745-2877ms on a
      // 5MB history) while the per-file paginated path stayed at ~20ms.
      await listCached();
      const srv = autoServer as unknown as {
        scannerManager: ScannerManagerView;
        fileWatcher: { unwatchDirectory(directory: string): void };
      };
      const scannerBefore = srv.scannerManager.current;
      expect(scannerBefore).toBeTruthy();

      // Take the real directory watcher out of the window. This test drives the
      // invalidation explicitly — "poked directly rather than waiting on
      // chokidar's debounce" — so a real event racing the poll below is noise
      // that shows up as a full-tree scan attributed to the reconcile under test.
      //
      // The directory that is actually watched is the PARENT: watchDirectory is
      // called only over projectsDirs(), which is join(configDir, "projects"),
      // and chokidar watches it recursively. An earlier version of this unwatched
      // projDir — a child of that — and unwatchDirectory returns early for a path
      // it never held, so it was a no-op that read as a guard.
      srv.fileWatcher.unwatchDirectory(join(profileDir, "projects"));

      const changed = join(projDir, "auto-a.jsonl");
      writeFileSync(
        changed,
        convLine("auto-a", "2026-06-07T11:00:00.000Z", "alpha continued externally"),
      );

      // A directory event may already be in flight from before the unwatch, and
      // awaitWriteFinish holds it ~500ms, so cancelling after the write is what
      // catches it. A late fire sets scannerStale with the path set already
      // drained by an earlier poll, and an armed flag with no paths falls back to
      // a full rescan in startBackgroundConversationReconcile — which is the exact
      // scan this test asserts does not happen.
      srv.scannerManager.markStaleDebounced.cancel();

      // Spy after the write so the counts scope to the reconcile below.
      //
      // The spy records each caller as well as the count. This assertion has failed
      // on CI repeatedly and has never reproduced locally in ~50 attempts across
      // five configurations, so a bare count costs a re-run and teaches nothing:
      // three separate call sites can reach scan(), and the failure has to say
      // which one did. Behaviour is unchanged — the original is still invoked.
      //
      // The caller alone is not enough, which the first fire showed: BOTH routes
      // into reconcileConversationsCacheFromDisk print an identical stack — mode
      // "files" with a drained path set, and mode "full" from
      // shouldRefreshProjectsFromHdd. So record the mode the background reconcile
      // was started with; that one field is what separates them.
      const reconcileModes: string[] = [];
      const reconcileMgr = (autoServer as unknown as { scannerManager: ScannerManagerView })
        .scannerManager;
      const realStart = reconcileMgr.startBackgroundReconcile;
      vi.spyOn(reconcileMgr, "startBackgroundReconcile").mockImplementation(function (
        this: unknown,
        mode?: string,
      ) {
        reconcileModes.push(mode ?? "full(default)");
        return realStart.call(this, mode);
      });

      const scanCallers: string[] = [];
      const realScan = ConversationScanner.prototype.scan;
      const scanSpy = vi.spyOn(ConversationScanner.prototype, "scan").mockImplementation(function (
        this: ConversationScanner,
        ...args: Parameters<typeof realScan>
      ) {
        scanCallers.push(
          (new Error().stack ?? "no stack")
            .split("\n")
            .slice(2, 6)
            .map((l) => l.trim())
            .join(" <- "),
        );
        return realScan.apply(this, args);
      });
      const refreshSpy = vi.spyOn(ConversationScanner.prototype, "refreshFile");

      // What onConversationChanged now records: the flag AND the path it is
      // about. Poked directly rather than waiting on chokidar's debounce.
      srv.scannerManager.staleFiles.add(changed);
      srv.scannerManager.stale = true;

      // Freshness is preserved for the file that actually changed.
      const after = await listCachedUntil((r) =>
        Boolean(r.conversations.find((c) => c.id === "auto-a")?.preview?.includes("externally")),
      );
      expect(after.conversations.find((c) => c.id === "auto-a")?.preview).toContain(
        "alpha continued externally",
      );

      // …and it cost a single-file refresh, not a full-tree rescan. Same
      // scanner instance + no scan() is what keeps auto-b's parsed snapshot
      // alive: scan() is the only call that clears the whole LRU, and
      // refreshFile evicts only its own file's keys.
      expect(
        scanSpy.mock.calls.length,
        `scan() ran during the per-file reconcile window.\nreconcile modes: ${reconcileModes.join(", ") || "(none recorded — the mode capture is broken, not the code)"}\ncallers:\n${scanCallers.join("\n") || "(none recorded — the stack capture is broken, not the code)"}`,
      ).toBe(0);
      expect(srv.scannerManager.current).toBe(scannerBefore);
      const refreshed = new Set(refreshSpy.mock.calls.map((c) => c[0]));
      expect([...refreshed]).toEqual([changed]);

      scanSpy.mockRestore();
      refreshSpy.mockRestore();
    });

    it("still rebuilds the whole index when the stale flag names no path", async () => {
      // Armed with an empty set means "stale, source unknown" — the pre-identity
      // meaning of the flag. That has to keep rebuilding from disk, or a
      // staleness signal from anywhere but onConversationChanged loses its
      // reconcile entirely. Driven through getScanner() rather than the list
      // endpoint so chokidar can't record a path mid-test and quietly route it
      // down the per-file branch instead.
      const srv = autoServer as unknown as { scannerManager: ScannerManagerView };
      await srv.scannerManager.get();
      const before = srv.scannerManager.current;
      expect(before).toBeTruthy();

      srv.scannerManager.staleFiles.clear();
      srv.scannerManager.stale = true;
      await srv.scannerManager.get();

      // Discarded and rebuilt — a fresh instance, flag disarmed.
      expect(srv.scannerManager.current).not.toBe(before);
      expect(srv.scannerManager.stale).toBe(false);
    });

    it("does not re-arm scannerStale when the debounce fires after paths were drained", async () => {
      // The #409 race: onConversationChanged adds a path and arms the debounce;
      // a list poll drains both via takeStaleFiles before the debounce fires;
      // the late fire must NOT set scannerStale with an empty set (that would
      // upgrade the next "files" reconcile into a full-tree rescan).
      await listCached();
      const srv = autoServer as unknown as { scannerManager: ScannerManagerView };
      expect(srv.scannerManager.ready).toBeTruthy();

      const changed = join(projDir, "auto-a.jsonl");
      srv.scannerManager.staleFiles.add(changed);
      srv.scannerManager.markStaleDebounced();

      // Drain before the debounce fires — the correct per-file reconcile path.
      srv.scannerManager.startBackgroundReconcile("files");
      expect(srv.scannerManager.staleFiles.size).toBe(0);
      expect(srv.scannerManager.stale).toBe(false);

      // Late debounce fire: must stay disarmed when no paths remain.
      srv.scannerManager.markStaleDebounced.flush();
      expect(srv.scannerManager.stale).toBe(false);
      expect(srv.scannerManager.staleFiles.size).toBe(0);
    });

    it("serves the cached list immediately while a routine reconcile runs in the background", async () => {
      // Prime the cache so there is something stale to serve.
      await listCached();

      // Make the rescan slow, and prove the request does NOT wait for it: a
      // blocking reconcile would take the full delay; stale-while-revalidate
      // returns at once with the cached rows.
      let releaseScan!: () => void;
      const scanGate = new Promise<void>((r) => {
        releaseScan = r;
      });
      const rescanMgr = (autoServer as unknown as { scannerManager: ScannerManagerView })
        .scannerManager;
      const orig = rescanMgr.rescanForRefresh;
      const spy = vi.spyOn(rescanMgr, "rescanForRefresh").mockImplementation(async function (
        this: unknown,
        ...args: unknown[]
      ) {
        await scanGate;
        return (orig as (...a: unknown[]) => Promise<unknown>).apply(this, args);
      });

      writeConv("auto-slow", "delta", "2026-06-07T12:00:00.000Z");
      (autoServer as unknown as { scannerManager: ScannerManagerView }).scannerManager.stale = true;

      const t0 = Date.now();
      const res = await listCached();
      const elapsed = Date.now() - t0;

      // Returned promptly with the stale rows, without the new one, while the
      // (gated) rescan is still running.
      expect(elapsed).toBeLessThan(1000);
      expect(res.conversations.map((c) => c.id)).not.toContain("auto-slow");

      // Let the background rescan finish; the next polls converge on fresh data.
      releaseScan();
      const after = await listCachedUntil((r) => r.conversations.some((c) => c.id === "auto-slow"));
      expect(after.conversations.map((c) => c.id)).toContain("auto-slow");
      spy.mockRestore();
    });
  });

  describe("GET /api/conversations/:id resumability classification", () => {
    let availPort: number;
    let availServer: StreamerServer;
    let profileDir: string;
    let liveCwd: string;
    let scannerDb: string;
    const auth = { Authorization: `Bearer ${API_KEY}` };

    const AVAILABLE = "avail-resumable-0001";
    const MISSING = "avail-pathmissing-0002";
    const WORKTREE = "avail-worktree-0003";

    const writeConv = (id: string, cwd: string) => {
      const projDir = join(profileDir, "projects", `-proj-${id}`);
      mkdirSync(projDir, { recursive: true });
      const line = (uuid: string, role: string, ts: string, text: string) =>
        `${JSON.stringify({
          type: role,
          uuid,
          timestamp: ts,
          sessionId: id,
          cwd,
          message: { role, model: "claude-sonnet-4-6", content: [{ type: "text", text }] },
        })}\n`;
      writeFileSync(
        join(projDir, `${id}.jsonl`),
        line(`${id}-u1`, "user", "2026-06-10T08:00:00.000Z", "hi") +
          line(`${id}-a1`, "assistant", "2026-06-10T08:00:05.000Z", "hello"),
      );
    };

    beforeEach(async () => {
      profileDir = mkdtempSync(join(tmpdir(), "threadbase-avail-profile-"));
      scannerDb = join(profileDir, "scanner.db");
      process.env.TB_SCANNER_DB = scannerDb;
      // A cwd that exists on disk (the temp dir itself) → resumable.
      liveCwd = mkdtempSync(join(tmpdir(), "threadbase-avail-live-cwd-"));
      writeConv(AVAILABLE, liveCwd);
      // A cwd that does not exist, and is not a worktree path → path_missing.
      writeConv(MISSING, "/tmp/threadbase-avail-gone-9e8d7c");
      // A cwd that does not exist and looks like a removed git worktree.
      writeConv(WORKTREE, "/tmp/some-repo/.worktrees/feature-x-gone");

      availPort = await getRandomPort();
      availServer = new StreamerServer({
        ...HOST_ISOLATION,
        port: availPort,
        apiKey: API_KEY,
        localNoAuth: false,
        verbose: false,
        disableDb: true,
        cacheDir: mkdtempSync(join(tmpdir(), "threadbase-avail-cache-")),
        scanProfiles: [
          { id: "avail", label: "Avail", configDir: profileDir, enabled: true, emoji: "🔎" },
        ],
      });
      await availServer.listen(availPort, { awaitReady: true });
      availPort = availServer.port;
    });

    afterEach(async () => {
      await availServer.close();
      delete process.env.TB_SCANNER_DB;
      rmSync(scannerDb, { force: true });
    });

    const fetchMeta = async (id: string) => {
      const res = await fetch(
        `http://localhost:${availPort}/api/conversations/${id}?msg_limit=80`,
        { headers: auth },
      );
      return { res, body: (await res.json()) as any };
    };

    it("marks a conversation resumable when its project dir exists", async () => {
      const { res, body } = await fetchMeta(AVAILABLE);
      expect(res.status).toBe(200);
      expect(body.messages.length).toBe(2);
      expect(body.meta.resumable).toBe(true);
      expect(body.meta.unavailable_reason).toBeUndefined();
    });

    it("serves history but flags path_missing when the project dir is gone", async () => {
      const { res, body } = await fetchMeta(MISSING);
      expect(res.status).toBe(200);
      expect(body.messages.length).toBe(2); // full history still served
      expect(body.meta.resumable).toBe(false);
      expect(body.meta.unavailable_reason).toBe("path_missing");
    });

    it("flags worktree_removed when the missing cwd is a worktree path", async () => {
      const { res, body } = await fetchMeta(WORKTREE);
      expect(res.status).toBe(200);
      expect(body.messages.length).toBe(2);
      expect(body.meta.resumable).toBe(false);
      expect(body.meta.unavailable_reason).toBe("worktree_removed");
    });

    it("returns 404 with code=not_found for an unknown id", async () => {
      const res = await fetch(
        `http://localhost:${availPort}/api/conversations/does-not-exist-9999?msg_limit=80`,
        { headers: auth },
      );
      expect(res.status).toBe(404);
      const body = (await res.json()) as { error: string; code: string };
      expect(body.code).toBe("not_found");
    });
  });

  describe("warm-up scanner reuse (Layer A)", () => {
    let reusePort: number;
    let reuseServer: StreamerServer;
    let profileDir: string;
    let isolatedScannerDb: string | null = null;
    let isolatedConfigDir: string | null = null;
    const convId = "reuse-session-4444";
    const auth = { Authorization: `Bearer ${API_KEY}` };

    afterEach(async () => {
      await reuseServer?.close();
      if (isolatedScannerDb) {
        delete process.env.TB_SCANNER_DB;
        rmSync(isolatedScannerDb, { force: true });
        isolatedScannerDb = null;
      }
      if (isolatedConfigDir) {
        delete process.env.THREADBASE_CONFIG_DIR;
        rmSync(isolatedConfigDir, { recursive: true, force: true });
        isolatedConfigDir = null;
      }
      vi.restoreAllMocks();
    });

    it("returns an explicit startup warm-up status from session and conversation fetches", async () => {
      let releaseScan!: () => void;
      const scanPending = new Promise<void>((resolve) => {
        releaseScan = resolve;
      });
      vi.spyOn(ConversationScanner.prototype, "scan").mockReturnValueOnce(scanPending as never);

      reusePort = await getRandomPort();
      reuseServer = new StreamerServer({
        port: reusePort,
        apiKey: API_KEY,
        localNoAuth: false,
        verbose: false,
        disableDb: true,
        cacheDir: mkdtempSync(join(tmpdir(), "threadbase-warmup-status-cache-")),
        scanProfiles: FIXTURE_PROFILES,
      });
      await reuseServer.listen(reusePort);
      reusePort = reuseServer.port;

      try {
        for (const path of [
          "/api/sessions?limit=50",
          "/api/sessions/not-yet-indexed",
          "/api/conversations/count",
          "/api/conversations?limit=50&offset=0",
          "/api/conversations/not-yet-indexed?msg_limit=80",
        ]) {
          const res = await fetch(`http://localhost:${reusePort}${path}`, { headers: auth });
          expect(res.status, path).toBe(503);
          await expect(res.json()).resolves.toMatchObject({
            code: "SERVER_WARMING_UP",
            warmupState: "startup",
          });
        }
      } finally {
        releaseScan();
      }
    });

    it("keeps other gated routes serving while an explicit refresh runs on a warm cache", async () => {
      reusePort = await getRandomPort();
      reuseServer = new StreamerServer({
        port: reusePort,
        apiKey: API_KEY,
        localNoAuth: false,
        verbose: false,
        disableDb: true,
        cacheDir: mkdtempSync(join(tmpdir(), "threadbase-refresh-status-cache-")),
        scanProfiles: FIXTURE_PROFILES,
        ...HOST_ISOLATION,
      });
      await reuseServer.listen(reusePort, { awaitReady: true });
      reusePort = reuseServer.port;

      let releaseScan!: () => void;
      let markScanStarted!: () => void;
      const scanPending = new Promise<void>((resolve) => {
        releaseScan = resolve;
      });
      const scanStarted = new Promise<void>((resolve) => {
        markScanStarted = resolve;
      });
      vi.spyOn(ConversationScanner.prototype, "scan").mockImplementationOnce((async () => {
        markScanStarted();
        await scanPending;
      }) as never);

      const refresh = fetch(
        `http://localhost:${reusePort}/api/conversations?refresh=1&limit=50&offset=0`,
        { headers: auth },
      );
      await scanStarted;

      const duringRefresh = await fetch(`http://localhost:${reusePort}/api/sessions/count`, {
        headers: auth,
      });
      expect(duringRefresh.status).toBe(200);

      releaseScan();
      expect((await refresh).status).toBe(200);
    });

    it("keeps other gated routes serving while a count refresh runs on a warm cache", async () => {
      reusePort = await getRandomPort();
      reuseServer = new StreamerServer({
        port: reusePort,
        apiKey: API_KEY,
        localNoAuth: false,
        verbose: false,
        disableDb: true,
        cacheDir: mkdtempSync(join(tmpdir(), "threadbase-count-refresh-status-cache-")),
        scanProfiles: FIXTURE_PROFILES,
        ...HOST_ISOLATION,
      });
      await reuseServer.listen(reusePort, { awaitReady: true });
      reusePort = reuseServer.port;

      let releaseScan!: () => void;
      let markScanStarted!: () => void;
      const scanPending = new Promise<void>((resolve) => {
        releaseScan = resolve;
      });
      const scanStarted = new Promise<void>((resolve) => {
        markScanStarted = resolve;
      });
      vi.spyOn(ConversationScanner.prototype, "scan").mockImplementationOnce((async () => {
        markScanStarted();
        await scanPending;
      }) as never);

      try {
        const count = await fetch(
          `http://localhost:${reusePort}/api/conversations/count?refresh=1`,
          { headers: auth },
        );
        expect(count.status).toBe(200);
        await scanStarted;

        const duringRefresh = await fetch(`http://localhost:${reusePort}/api/sessions/count`, {
          headers: auth,
        });
        expect(duringRefresh.status).toBe(200);
      } finally {
        releaseScan();
      }
    });

    it("acknowledges reset_rescan while fetches report cache_reset", async () => {
      isolatedConfigDir = mkdtempSync(join(tmpdir(), "threadbase-reset-status-config-"));
      process.env.THREADBASE_CONFIG_DIR = isolatedConfigDir;
      reusePort = await getRandomPort();
      reuseServer = new StreamerServer({
        port: reusePort,
        apiKey: API_KEY,
        localNoAuth: false,
        verbose: false,
        disableDb: true,
        cacheDir: mkdtempSync(join(tmpdir(), "threadbase-reset-status-cache-")),
        scanProfiles: FIXTURE_PROFILES,
      });
      await reuseServer.listen(reusePort, { awaitReady: true });
      reusePort = reuseServer.port;

      const monitor = (reuseServer as unknown as { cacheMonitor: object }).cacheMonitor;
      Reflect.set(monitor, "_pending", {
        fingerprint: "sha256:test-reset",
        severity: "low",
        detectedAt: new Date().toISOString(),
        missingCount: 0,
        totalRows: 0,
        backupPath: join(isolatedConfigDir, "already-backed-up.db"),
        missing: [],
      });

      let releaseScan!: () => void;
      let markScanStarted!: () => void;
      const scanPending = new Promise<void>((resolve) => {
        releaseScan = resolve;
      });
      const scanStarted = new Promise<void>((resolve) => {
        markScanStarted = resolve;
      });
      vi.spyOn(ConversationScanner.prototype, "scan").mockImplementationOnce((async () => {
        markScanStarted();
        await scanPending;
      }) as never);

      const resolved = await fetch(`http://localhost:${reusePort}/api/cache/alert/resolve`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({ fingerprint: "sha256:test-reset", action: "reset_rescan" }),
      });
      expect(resolved.status).toBe(200);
      await scanStarted;

      const duringReset = await fetch(`http://localhost:${reusePort}/api/conversations/count`, {
        headers: auth,
      });
      expect(duringReset.status).toBe(503);
      await expect(duringReset.json()).resolves.toMatchObject({
        code: "SERVER_WARMING_UP",
        warmupState: "cache_reset",
      });

      releaseScan();
    });

    it("uses a non-persistent scanner for startup warm-up when a persisted stat cache exists", async () => {
      profileDir = mkdtempSync(join(tmpdir(), "threadbase-statcache-profile-"));
      const projDir = join(profileDir, "projects", "-proj-statcache");
      mkdirSync(projDir, { recursive: true });
      const jsonlPath = join(projDir, `${convId}.jsonl`);
      writeFileSync(
        jsonlPath,
        `${JSON.stringify({
          type: "user",
          uuid: "sc-u1",
          timestamp: "2026-06-10T08:00:00.000Z",
          sessionId: convId,
          cwd: profileDir,
          message: { role: "user", content: [{ type: "text", text: "hi" }] },
        })}\n`,
      );

      const cacheDir = mkdtempSync(join(tmpdir(), "threadbase-statcache-cache-"));
      const cache = ConversationCache.open(join(cacheDir, "cache.db"), 10);
      cache.upsertFromScannerMeta([
        {
          id: convId,
          sessionId: convId,
          filePath: jsonlPath,
          projectPath: profileDir,
          projectName: "statcache",
          title: "statcache",
          messageCount: 1,
          timestamp: "2026-06-10T08:00:00.000Z",
          preview: "cached preview",
          toolNames: [],
        },
      ]);
      // A cached row without stored search text (#1311) or without a search-index
      // document is re-parsed on purpose.
      cache.replaceSearchTexts(new Map([[convId, "hi"]]));
      const { mtimeMs, size } = statSync(jsonlPath);
      cache.searchIndex.enqueue(
        { id: convId, sessionId: convId, filePath: jsonlPath, toolNames: [] } as never,
        { text: "hi", thinking: "", tools: "" },
        { mtimeMs, size },
      );
      await new Promise((resolve) => setImmediate(resolve)); // let the index write it
      cache.close();

      const scanCalls: Array<{ persistent: boolean; hasStatCache: boolean }> = [];
      const realScan = ConversationScanner.prototype.scan;
      vi.spyOn(ConversationScanner.prototype, "scan").mockImplementation(async function (
        this: ConversationScanner,
        options: unknown,
      ) {
        scanCalls.push({
          persistent: (this as unknown as { persistent: boolean }).persistent,
          hasStatCache: !!(options as { statCache?: unknown } | undefined)?.statCache,
        });
        return (realScan as (...a: unknown[]) => Promise<unknown>).call(this, options);
      } as never);

      reusePort = await getRandomPort();
      reuseServer = new StreamerServer({
        ...HOST_ISOLATION,
        port: reusePort,
        apiKey: API_KEY,
        localNoAuth: false,
        verbose: false,
        disableDb: true,
        cacheDir,
        codexRoots: [],
        scanProfiles: [
          { id: "statcache", label: "StatCache", configDir: profileDir, enabled: true, emoji: "S" },
        ],
      });
      await reuseServer.listen(reusePort, { awaitReady: true });
      reusePort = reuseServer.port;

      expect(scanCalls).toContainEqual({ persistent: false, hasStatCache: true });
    });

    it("does not re-scan on the first request after warm-up completes", async () => {
      profileDir = mkdtempSync(join(tmpdir(), "threadbase-reuse-profile-"));
      const projDir = join(profileDir, "projects", "-proj-reuse");
      mkdirSync(projDir, { recursive: true });
      const line = (uuid: string, role: string, ts: string, text: string) =>
        `${JSON.stringify({
          type: role,
          uuid,
          timestamp: ts,
          sessionId: convId,
          cwd: profileDir, // exists → resumable, irrelevant here
          message: { role, content: [{ type: "text", text }] },
        })}\n`;
      writeFileSync(
        join(projDir, `${convId}.jsonl`),
        line("r-u1", "user", "2026-06-10T08:00:00.000Z", "hi") +
          line("r-a1", "assistant", "2026-06-10T08:00:05.000Z", "hello"),
      );

      reusePort = await getRandomPort();
      reuseServer = new StreamerServer({
        ...HOST_ISOLATION,
        port: reusePort,
        apiKey: API_KEY,
        localNoAuth: false,
        verbose: false,
        disableDb: true,
        cacheDir: mkdtempSync(join(tmpdir(), "threadbase-reuse-cache-")),
        scanProfiles: [
          { id: "reuse", label: "Reuse", configDir: profileDir, enabled: true, emoji: "♻️" },
        ],
      });
      // awaitReady → warm-up scan finishes (and is adopted) before we continue.
      await reuseServer.listen(reusePort, { awaitReady: true });
      reusePort = reuseServer.port;

      // Spy AFTER warm-up so the count is scoped to post-warm-up scans only.
      // (The prototype spy is process-global, so baselining here avoids
      // counting the warm-up scan and any concurrent server's scans.)
      const scanSpy = vi.spyOn(ConversationScanner.prototype, "scan");

      // A detail request after warm-up must reuse the adopted scanner — the
      // whole point of Layer A. If the warm-up scanner weren't adopted, this
      // request would trigger a fresh full scan here.
      const res = await fetch(
        `http://localhost:${reusePort}/api/conversations/${convId}?msg_limit=80`,
        { headers: auth },
      );
      expect(res.status).toBe(200);
      expect(scanSpy.mock.calls.length).toBe(0); // no scan triggered by the request
    });

    it("does not full-rescan the detail path while scannerStale is set (Bug 2 stall)", async () => {
      profileDir = mkdtempSync(join(tmpdir(), "threadbase-stale-profile-"));
      const projDir = join(profileDir, "projects", "-proj-stale");
      mkdirSync(projDir, { recursive: true });
      const jsonlPath = join(projDir, `${convId}.jsonl`);
      const line = (uuid: string, role: string, ts: string, text: string) =>
        `${JSON.stringify({
          type: role,
          uuid,
          timestamp: ts,
          sessionId: convId,
          cwd: profileDir,
          message: { role, content: [{ type: "text", text }] },
        })}\n`;
      writeFileSync(
        jsonlPath,
        line("s-u1", "user", "2026-06-10T08:00:00.000Z", "hi") +
          line("s-a1", "assistant", "2026-06-10T08:00:05.000Z", "hello"),
      );

      reusePort = await getRandomPort();
      reuseServer = new StreamerServer({
        ...HOST_ISOLATION,
        port: reusePort,
        apiKey: API_KEY,
        localNoAuth: false,
        verbose: false,
        disableDb: true,
        cacheDir: mkdtempSync(join(tmpdir(), "threadbase-stale-cache-")),
        scanProfiles: [
          { id: "stale", label: "Stale", configDir: profileDir, enabled: true, emoji: "⏳" },
        ],
      });
      // awaitReady → warm-up scan finishes and is adopted before we continue.
      await reuseServer.listen(reusePort, { awaitReady: true });
      reusePort = reuseServer.port;

      // Spy AFTER warm-up so the count is scoped to the request below — a full
      // rescan on the detail path while stale would show up here as scan() calls.
      const scanSpy = vi.spyOn(ConversationScanner.prototype, "scan");

      // Simulate the onConversationChanged stale-flip that lands between requests
      // under active-session churn: a sibling file changed, so the global scanner
      // is marked stale. Pre-fix, the detail request would honor this and pay a
      // full-tree rescan (the 14–78s stall). Post-fix it must reuse the indexed
      // scanner and never call scan().
      (reuseServer as unknown as { scannerManager: ScannerManagerView }).scannerManager.stale =
        true;

      const res = await fetch(
        `http://localhost:${reusePort}/api/conversations/${convId}?msg_limit=80`,
        { headers: auth },
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { messages: Array<{ text: string }> };

      // Success criterion: no full-tree scan() on the detail path while stale.
      expect(scanSpy.mock.calls.length).toBe(0);
      // The request still serves correct content (not an empty/error body).
      expect(body.messages.length).toBe(2);
      // The global stale flag stays set so the next list-level call still rescans.
      expect(
        (reuseServer as unknown as { scannerManager: ScannerManagerView }).scannerManager.stale,
      ).toBe(true);
    });

    it("serves a detail fetch mid-fullRescan without waiting for the scan (#368)", async () => {
      // Acceptance: a detail fetch issued while rescanForRefresh is in flight
      // returns the conversation and does not wait for the scan to finish.
      profileDir = mkdtempSync(join(tmpdir(), "threadbase-midrescan-profile-"));
      const projDir = join(profileDir, "projects", "-proj-mid");
      mkdirSync(projDir, { recursive: true });
      const jsonlPath = join(projDir, `${convId}.jsonl`);
      writeFileSync(
        jsonlPath,
        `${JSON.stringify({
          type: "user",
          uuid: "m-u1",
          timestamp: "2026-06-10T08:00:00.000Z",
          sessionId: convId,
          cwd: profileDir,
          message: { role: "user", content: [{ type: "text", text: "hi" }] },
        })}\n`,
      );

      reusePort = await getRandomPort();
      reuseServer = new StreamerServer({
        ...HOST_ISOLATION,
        port: reusePort,
        apiKey: API_KEY,
        localNoAuth: false,
        verbose: false,
        disableDb: true,
        cacheDir: mkdtempSync(join(tmpdir(), "threadbase-midrescan-cache-")),
        scanProfiles: [
          { id: "mid", label: "Mid", configDir: profileDir, enabled: true, emoji: "🔄" },
        ],
      });
      await reuseServer.listen(reusePort, { awaitReady: true });
      reusePort = reuseServer.port;

      const srv = reuseServer as unknown as { scannerManager: ScannerManagerView };
      const scannerBefore = srv.scannerManager.current;
      expect(scannerBefore).toBeTruthy();

      // Gate the shadow scan so it stays in flight while we hit the detail path.
      let releaseScan!: () => void;
      const scanGate = new Promise<void>((r) => {
        releaseScan = r;
      });
      const realScan = ConversationScanner.prototype.scan;
      const scanSpy = vi.spyOn(ConversationScanner.prototype, "scan").mockImplementation(function (
        this: ConversationScanner,
        ...args: Parameters<typeof realScan>
      ) {
        const opts = args[0] as { fullRescan?: boolean } | undefined;
        if (opts?.fullRescan) {
          return scanGate.then(() => realScan.apply(this, args));
        }
        return realScan.apply(this, args);
      });

      // Kick a full rescan in the background (do not await).
      const rescanPromise = srv.scannerManager.rescanForRefresh();
      // Give the gated scan a tick to assign scannerReady.
      await new Promise((r) => setTimeout(r, 20));
      expect(srv.scannerManager.ready).toBeTruthy();
      // Previous generation still installed — shadow has not swapped yet.
      expect(srv.scannerManager.current).toBe(scannerBefore);

      const t0 = Date.now();
      const res = await fetch(
        `http://localhost:${reusePort}/api/conversations/${convId}?msg_limit=80`,
        { headers: auth },
      );
      const elapsed = Date.now() - t0;
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        messages: Array<{ text: string }>;
        meta: { id: string };
      };
      expect(body.meta.id).toBe(convId);
      expect(body.messages.length).toBeGreaterThan(0);
      // Must not have waited on the gated full rescan (gate never released yet).
      expect(elapsed).toBeLessThan(500);

      releaseScan();
      await rescanPromise;
      scanSpy.mockRestore();
    });

    it("reconciles single-file drift on the stale detail path via refreshFile, not scan()", async () => {
      // Deterministic unit-level proof that the detail path reconciles the one
      // conversation it serves with refreshFile (cheap, single-file) instead of
      // a full-tree scan — even when scannerStale is set. Driving
      // findConversationByUuid directly with a mocked stale snapshot avoids the
      // chokidar watcher racing ahead and refreshing the file first.
      profileDir = mkdtempSync(join(tmpdir(), "threadbase-drift-profile-"));
      reusePort = await getRandomPort();
      reuseServer = new StreamerServer({
        ...HOST_ISOLATION,
        port: reusePort,
        apiKey: API_KEY,
        localNoAuth: false,
        verbose: false,
        disableDb: true,
        cacheDir: mkdtempSync(join(tmpdir(), "threadbase-drift-cache-")),
        scanProfiles: [
          { id: "drift", label: "Drift", configDir: profileDir, enabled: true, emoji: "🌊" },
        ],
      });
      await reuseServer.listen(reusePort, { awaitReady: true });
      reusePort = reuseServer.port;

      const srv = reuseServer as unknown as {
        scannerManager: ScannerManagerView;
        conversationHandlers: { findConversationByUuid: (uuid: string) => Promise<unknown> };
        inFlightCacheWrites: Set<Promise<unknown>>;
      };

      const staleSnapshot = {
        id: convId,
        sessionId: convId,
        filePath: "/tmp/drift.jsonl",
        timestamp: "2026-06-10T08:00:05.000Z",
        messageCount: 2,
        messages: [],
      };

      // Force the indexed scanner to return the stale snapshot, mark it stale on
      // disk, and capture the refresh. scan() must never be called.
      const scanSpy = vi.spyOn(ConversationScanner.prototype, "scan");
      const getConvSpy = vi
        .spyOn(ConversationScanner.prototype, "getConversation")
        .mockResolvedValue(staleSnapshot as never);
      const refreshSpy = vi
        .spyOn(ConversationScanner.prototype, "refreshFile")
        .mockResolvedValue({ id: convId, messageCount: 3 } as never);
      vi.spyOn(srv.scannerManager, "isConversationSnapshotStale").mockReturnValue(true);
      vi.spyOn(PTYManager.prototype, "hasSession").mockReturnValue(false);

      srv.scannerManager.stale = true;
      // Stale-while-revalidate: the response is the current snapshot, served
      // synchronously without awaiting the parse. scan() must never be called;
      // the single-file refresh runs in the background (tracked so close()
      // awaits it) rather than blocking the request behind a full-tree scan.
      const result = (await srv.conversationHandlers.findConversationByUuid(convId)) as {
        messageCount: number;
      };
      expect(result.messageCount).toBe(2);
      expect(scanSpy.mock.calls.length).toBe(0);

      // Drain the tracked background refresh, then confirm it hit the one file.
      await Promise.all([...srv.inFlightCacheWrites]);
      expect(refreshSpy).toHaveBeenCalledWith("/tmp/drift.jsonl");
      // Stale flag untouched: a subsequent list-level getScanner() still rescans.
      expect(srv.scannerManager.stale).toBe(true);
      void getConvSpy;
    });

    it("single-flights refreshFile: 20 concurrent stale detail requests → one parse", async () => {
      // A live, actively-appended file's mtime is always newer than the
      // snapshot, so pre-guard every request refreshed. The single-flight +
      // TTL guard collapses a retry storm to one underlying refreshFile.
      profileDir = mkdtempSync(join(tmpdir(), "threadbase-sf-profile-"));
      reusePort = await getRandomPort();
      reuseServer = new StreamerServer({
        ...HOST_ISOLATION,
        port: reusePort,
        apiKey: API_KEY,
        localNoAuth: false,
        verbose: false,
        disableDb: true,
        cacheDir: mkdtempSync(join(tmpdir(), "threadbase-sf-cache-")),
        scanProfiles: [
          { id: "sf", label: "SF", configDir: profileDir, enabled: true, emoji: "🌊" },
        ],
      });
      await reuseServer.listen(reusePort, { awaitReady: true });
      reusePort = reuseServer.port;

      const srv = reuseServer as unknown as {
        scannerManager: ScannerManagerView;
        conversationHandlers: { findConversationByUuid: (uuid: string) => Promise<unknown> };
        inFlightCacheWrites: Set<Promise<unknown>>;
      };

      const snapshot = {
        id: convId,
        sessionId: convId,
        filePath: "/tmp/sf.jsonl",
        timestamp: "2026-06-10T08:00:05.000Z",
        messageCount: 2,
        messages: [],
      };
      vi.spyOn(ConversationScanner.prototype, "getConversation").mockResolvedValue(
        snapshot as never,
      );
      // A refresh that stays pending until we release it, so all 20 requests
      // land while it is in flight and coalesce onto the same promise.
      let release!: () => void;
      const gate = new Promise<void>((r) => {
        release = () => r();
      });
      const refreshSpy = vi
        .spyOn(ConversationScanner.prototype, "refreshFile")
        .mockImplementation(async () => {
          await gate;
          return { id: convId, messageCount: 3 } as never;
        });
      vi.spyOn(srv.scannerManager, "isConversationSnapshotStale").mockReturnValue(true);
      vi.spyOn(PTYManager.prototype, "hasSession").mockReturnValue(false);

      const results = await Promise.all(
        Array.from({ length: 20 }, () => srv.conversationHandlers.findConversationByUuid(convId)),
      );
      // Every request got the snapshot immediately (SWR), before any refresh
      // completed.
      for (const r of results) expect((r as { messageCount: number }).messageCount).toBe(2);
      expect(refreshSpy).toHaveBeenCalledTimes(1);

      release();
      await Promise.all([...srv.inFlightCacheWrites]);
      expect(refreshSpy).toHaveBeenCalledTimes(1);
    });

    it("live-session bypass: hasSession true → zero refreshFile from the detail path", async () => {
      profileDir = mkdtempSync(join(tmpdir(), "threadbase-live-profile-"));
      reusePort = await getRandomPort();
      reuseServer = new StreamerServer({
        ...HOST_ISOLATION,
        port: reusePort,
        apiKey: API_KEY,
        localNoAuth: false,
        verbose: false,
        disableDb: true,
        cacheDir: mkdtempSync(join(tmpdir(), "threadbase-live-cache-")),
        scanProfiles: [
          { id: "live", label: "Live", configDir: profileDir, enabled: true, emoji: "🔴" },
        ],
      });
      await reuseServer.listen(reusePort, { awaitReady: true });
      reusePort = reuseServer.port;

      const srv = reuseServer as unknown as {
        scannerManager: ScannerManagerView;
        conversationHandlers: { findConversationByUuid: (uuid: string) => Promise<unknown> };
      };

      const snapshot = {
        id: convId,
        sessionId: convId,
        filePath: "/tmp/live.jsonl",
        timestamp: "2026-06-10T08:00:05.000Z",
        messageCount: 2,
        messages: [],
      };
      vi.spyOn(ConversationScanner.prototype, "getConversation").mockResolvedValue(
        snapshot as never,
      );
      const refreshSpy = vi.spyOn(ConversationScanner.prototype, "refreshFile");
      // Even though the on-disk file looks stale, a live session must bypass the
      // stale-check entirely.
      const staleSpy = vi
        .spyOn(srv.scannerManager, "isConversationSnapshotStale")
        .mockReturnValue(true);
      vi.spyOn(PTYManager.prototype, "hasSession").mockReturnValue(true);

      const result = (await srv.conversationHandlers.findConversationByUuid(convId)) as {
        messageCount: number;
      };
      expect(result.messageCount).toBe(2);
      expect(refreshSpy).not.toHaveBeenCalled();
      // The stale-check itself is skipped on the live path.
      expect(staleSpy).not.toHaveBeenCalled();
    });

    it("TTL: two sequential stale requests inside the window → one refresh; spaced beyond it → two", async () => {
      profileDir = mkdtempSync(join(tmpdir(), "threadbase-ttl-profile-"));
      reusePort = await getRandomPort();
      reuseServer = new StreamerServer({
        ...HOST_ISOLATION,
        port: reusePort,
        apiKey: API_KEY,
        localNoAuth: false,
        verbose: false,
        disableDb: true,
        cacheDir: mkdtempSync(join(tmpdir(), "threadbase-ttl-cache-")),
        scanProfiles: [
          { id: "ttl", label: "TTL", configDir: profileDir, enabled: true, emoji: "⏱️" },
        ],
      });
      await reuseServer.listen(reusePort, { awaitReady: true });
      reusePort = reuseServer.port;

      const srv = reuseServer as unknown as {
        scannerManager: ScannerManagerView;
        conversationHandlers: { findConversationByUuid: (uuid: string) => Promise<unknown> };
        inFlightCacheWrites: Set<Promise<unknown>>;
      };

      const snapshot = {
        id: convId,
        sessionId: convId,
        filePath: "/tmp/ttl.jsonl",
        timestamp: "2026-06-10T08:00:05.000Z",
        messageCount: 2,
        messages: [],
      };
      vi.spyOn(ConversationScanner.prototype, "getConversation").mockResolvedValue(
        snapshot as never,
      );
      const refreshSpy = vi
        .spyOn(ConversationScanner.prototype, "refreshFile")
        .mockResolvedValue({ id: convId, messageCount: 3 } as never);
      vi.spyOn(srv.scannerManager, "isConversationSnapshotStale").mockReturnValue(true);
      vi.spyOn(PTYManager.prototype, "hasSession").mockReturnValue(false);

      // First request refreshes; drain it so its completedAt is stamped.
      await srv.conversationHandlers.findConversationByUuid(convId);
      await Promise.all([...srv.inFlightCacheWrites]);
      expect(refreshSpy).toHaveBeenCalledTimes(1);

      // Second request within REFRESH_TTL_MS (2s) → skipped, no new refresh.
      await srv.conversationHandlers.findConversationByUuid(convId);
      await Promise.all([...srv.inFlightCacheWrites]);
      expect(refreshSpy).toHaveBeenCalledTimes(1);

      // Advance past the TTL (REFRESH_TTL_MS = 2000 in server.ts) → the next
      // request refreshes again. Fake timers only for the clock the guard reads
      // (Date.now).
      vi.useFakeTimers();
      vi.setSystemTime(Date.now() + 2000 + 1);
      try {
        await srv.conversationHandlers.findConversationByUuid(convId);
        await Promise.all([...srv.inFlightCacheWrites]);
      } finally {
        vi.useRealTimers();
      }
      expect(refreshSpy).toHaveBeenCalledTimes(2);
    });

    it("returns the count?refresh=1 quickly without a synchronous full scan", async () => {
      // refresh=1 used to force a full scan() on the request path; on a cold/empty
      // index that scan walks every JSONL and blocks ~16s, tripping mobile's
      // request timeout. Post-fix it serves the cached total immediately and
      // reconciles in the background — fast regardless of refresh.
      profileDir = mkdtempSync(join(tmpdir(), "threadbase-count-refresh-profile-"));
      isolatedScannerDb = join(profileDir, "scanner.db");
      process.env.TB_SCANNER_DB = isolatedScannerDb;
      const projDir = join(profileDir, "projects", "-proj-count");
      mkdirSync(projDir, { recursive: true });
      writeFileSync(
        join(projDir, `${convId}.jsonl`),
        `${JSON.stringify({
          type: "user",
          uuid: "c-u1",
          timestamp: "2026-06-10T08:00:00.000Z",
          sessionId: convId,
          cwd: profileDir,
          message: { role: "user", content: [{ type: "text", text: "hi" }] },
        })}\n`,
      );

      reusePort = await getRandomPort();
      reuseServer = new StreamerServer({
        ...HOST_ISOLATION,
        port: reusePort,
        apiKey: API_KEY,
        localNoAuth: false,
        verbose: false,
        disableDb: true,
        cacheDir: mkdtempSync(join(tmpdir(), "threadbase-count-refresh-cache-")),
        codexRoots: [], // don't scan ~/.codex/sessions — only the one test conversation
        scanProfiles: [
          { id: "count", label: "Count", configDir: profileDir, enabled: true, emoji: "🔢" },
        ],
      });
      // awaitReady → warm-up scan populates the cache with the one conversation.
      await reuseServer.listen(reusePort, { awaitReady: true });
      reusePort = reuseServer.port;

      // Spy AFTER warm-up: the background reconcile fires a scan() (fire-and-
      // forget), but the request must RESOLVE before that scan finishes. Gate
      // scan() so a request that blocked on it would never return in time.
      let releaseScan: () => void = () => {};
      const scanGate = new Promise<void>((r) => {
        releaseScan = r;
      });
      const realScan = ConversationScanner.prototype.scan;
      vi.spyOn(ConversationScanner.prototype, "scan").mockImplementation(async function (
        this: ConversationScanner,
        ...args: unknown[]
      ) {
        await scanGate;
        return (realScan as (...a: unknown[]) => Promise<unknown>).apply(this, args);
      } as never);

      const started = Date.now();
      const res = await fetch(`http://localhost:${reusePort}/api/conversations/count?refresh=1`, {
        headers: auth,
      });
      const elapsed = Date.now() - started;
      releaseScan();

      expect(res.status).toBe(200);
      const body = (await res.json()) as { total: number };
      // Correct total served from the cache populated by warm-up.
      expect(body.total).toBe(1);
      // Fast: returned even though the (background) scan was still gated — the
      // request never blocked on the full rescan.
      expect(elapsed).toBeLessThan(2000);
    });
  });
});
