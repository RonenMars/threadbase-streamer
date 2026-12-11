import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StreamerServer } from "../src/server";

const SESSION_ID = "019edbc1-13a7-7fa1-80b4-7eafc270f03e";
const FIXTURE = join(__dirname, "fixtures", "codex-rollout.jsonl");
const API_KEY = "tb_external_liveness_key_0000000000";
const auth = { Authorization: `Bearer ${API_KEY}` };

describe("conversations tagged with the outside process running them", () => {
  let server: StreamerServer;
  let baseUrl: string;
  let tmpBase: string;

  const get = async (path: string) => (await fetch(`${baseUrl}${path}`, { headers: auth })).json();

  beforeEach(async () => {
    tmpBase = mkdtempSync(join(tmpdir(), "threadbase-external-liveness-"));
    process.env.TB_SCANNER_DB = join(tmpBase, "scanner.db");
    const root = join(tmpBase, "codex-sessions", "2026", "06", "18");
    mkdirSync(root, { recursive: true });
    copyFileSync(FIXTURE, join(root, `rollout-2026-06-18T20-22-04-${SESSION_ID}.jsonl`));
    server = new StreamerServer({
      port: 0,
      apiKey: API_KEY,
      localNoAuth: false,
      verbose: false,
      disableDb: true,
      cacheDir: join(tmpBase, "cache"),
      scanProfiles: [],
      codexRoots: [join(tmpBase, "codex-sessions")],
      scannerPersistent: false,
    });
    await server.listen(0, { awaitReady: true });
    baseUrl = `http://localhost:${server.port}`;
  });

  afterEach(async () => {
    await server.close();
    delete process.env.TB_SCANNER_DB;
    rmSync(tmpBase, { recursive: true, force: true });
  });

  /** Make discovery report an outside process on `id`, without scanning real processes. */
  async function discoverOutside(id: string, projectPath: string) {
    vi.spyOn((server as any).sessionHandlers, "refreshDiscovery").mockImplementation(async () => {
      (server as any).sessionStore.setDiscovered([
        {
          pid: 4242,
          provider: "codex-cli",
          projectPath,
          projectName: "p",
          branch: "main",
          conversationId: id,
          startedAt: new Date(),
        },
      ]);
      return [];
    });
  }

  it("tags the list row, the single view and the project summary", async () => {
    const before = (await get("/api/conversations?limit=50")) as any;
    const row = before.conversations.find((c: any) => c.id.includes(SESSION_ID));
    expect(row).toBeDefined();
    // control: nothing is running outside, so nothing is tagged
    expect(row.ownership).toBeUndefined();
    const projectsBefore = (await get("/api/projects/summary")) as any;
    expect(JSON.stringify(projectsBefore)).not.toContain('liveExternalCount":1');

    await discoverOutside(row.id, row.projectPath);

    const after = (await get("/api/conversations?limit=50")) as any;
    const tagged = after.conversations.find((c: any) => c.id === row.id);
    expect(tagged.ownership).toBe("external");
    expect(tagged.processLiveness).toBe("alive");

    const one = (await get(`/api/conversations/${row.id}?msg_limit=5`)) as any;
    expect(one.meta.ownership).toBe("external");
    expect(one.meta.processLiveness).toBe("alive");

    const projects = (await get("/api/projects/summary")) as any;
    const list = projects.projects ?? projects;
    const proj = list.find((p: any) => p.path === row.projectPath);
    expect(proj.liveExternalCount).toBe(1);
  });

  it("tags a conversation with the live status of the managed session running it", async () => {
    const before = (await get("/api/conversations?limit=50")) as any;
    const row = before.conversations.find((c: any) => c.id.includes(SESSION_ID));
    expect(row.liveSessionStatus).toBeUndefined();

    const store = (server as any).sessionStore;
    const managed = (status: string, extra: object = {}) => ({
      id: "pty-placeholder",
      boundConversationId: row.id,
      projectPath: row.projectPath,
      projectName: "p",
      branch: "main",
      status,
      startedAt: new Date(),
      completedAt: null,
      promptCount: 0,
      lastOutput: "",
      ...extra,
    });

    store.addManaged(managed("running"));
    const running = (await get("/api/conversations?limit=50")) as any;
    expect(running.conversations.find((c: any) => c.id === row.id).liveSessionStatus).toBe(
      "running",
    );
    const one = (await get(`/api/conversations/${row.id}?msg_limit=5`)) as any;
    expect(one.meta.liveSessionStatus).toBe("running");

    const found = (await get("/api/search?q=security&limit=50")) as any;
    expect(found.conversations.find((c: any) => c.id === row.id).liveSessionStatus).toBe("running");

    store.updateManaged("pty-placeholder", { status: "waiting_input" });
    const waiting = (await get("/api/conversations?limit=50")) as any;
    expect(waiting.conversations.find((c: any) => c.id === row.id).liveSessionStatus).toBe(
      "waiting_input",
    );

    store.updateManaged("pty-placeholder", { status: "idle" });
    const idle = (await get("/api/conversations?limit=50")) as any;
    expect(idle.conversations.find((c: any) => c.id === row.id).liveSessionStatus).toBeUndefined();

    store.updateManaged("pty-placeholder", { status: "running", rehydrated: true });
    const stub = (await get("/api/conversations?limit=50")) as any;
    expect(stub.conversations.find((c: any) => c.id === row.id).liveSessionStatus).toBeUndefined();
  });

  it("tags a search result, and does not wait for a slow discovery scan", async () => {
    const q = "/api/search?q=security&limit=50";
    const before = (await get(q)) as any;
    const row = before.conversations.find((c: any) => c.id.includes(SESSION_ID));
    // control: the query finds the conversation, and nothing outside is running
    expect(row).toBeDefined();
    expect(row.ownership).toBeUndefined();

    await discoverOutside(row.id, row.projectPath);
    const after = (await get(q)) as any;
    const tagged = after.conversations.find((c: any) => c.id === row.id);
    expect(tagged.ownership).toBe("external");
    expect(tagged.processLiveness).toBe("alive");

    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const refresh = vi
      .spyOn((server as any).sessionHandlers, "refreshDiscovery")
      .mockImplementation(async () => {
        await gate;
        return [];
      });
    const started = Date.now();
    const slow = (await get(q)) as any;
    const elapsed = Date.now() - started;
    release();
    expect(refresh).toHaveBeenCalled();
    expect(slow.conversations.find((c: any) => c.id === row.id)).toBeDefined();
    expect(elapsed).toBeLessThan(2000);
  });

  it("the single view does not wait for a slow discovery scan", async () => {
    const list = (await get("/api/conversations?limit=50")) as any;
    const id = list.conversations.find((c: any) => c.id.includes(SESSION_ID)).id;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const refresh = vi
      .spyOn((server as any).sessionHandlers, "refreshDiscovery")
      .mockImplementation(async () => {
        await gate;
        return [];
      });
    const t0 = Date.now();
    const one = (await get(`/api/conversations/${id}?msg_limit=5`)) as any;
    const elapsed = Date.now() - t0;
    expect(refresh).toHaveBeenCalled(); // positive control: the scan was asked for, just not awaited
    expect(one.meta.id).toBe(id);
    expect(elapsed).toBeLessThan(2000);
    release();
  });

  it("serves a discovered session with the cache row's last activity, not now", async () => {
    const list = (await get("/api/conversations?limit=50")) as any;
    const row = list.conversations.find((c: any) => c.id.includes(SESSION_ID));
    // control: the fixture's last write is months old, so "now" would be wrong
    expect(Date.now() - Date.parse(row.lastActivity)).toBeGreaterThan(3_600_000);
    await discoverOutside(row.id, row.projectPath);
    const sessions = (await get("/api/sessions")) as any;
    const listed = (sessions.sessions ?? sessions).find((s: any) => s.id === row.id);
    expect(listed.ownership).toBe("external");
    expect(listed.lastActivityAt).toBe(row.lastActivity);
    const one = (await get(`/api/sessions/${row.id}`)) as any;
    expect((one.session ?? one).lastActivityAt).toBe(row.lastActivity);
  });

  it("treats a negative limit or offset as the floor, not as unbounded", async () => {
    const res = (await get("/api/conversations?limit=-1&offset=-5")) as any;
    expect(res.offset).toBe(0);
    expect(res.conversations.length).toBeGreaterThanOrEqual(1);
  });
});
