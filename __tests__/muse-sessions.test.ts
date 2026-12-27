// A Muse session through the real HTTP and WebSocket surface, against a fake
// `muse serve`. The runner's own behaviour is pinned in muse-runner.test.ts;
// this covers what the server does with it.

import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  utimesSync,
  writeFileSync,
} from "fs";
import { homedir, tmpdir } from "os";
import { dirname, join } from "path";
import WebSocket from "ws";
import type { AppServerTransport } from "../src/codex-app-server-client";

let museExe: string | null = process.execPath;
vi.mock("../src/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/platform")>()),
  locateProviderExe: () => museExe,
}));
vi.mock("node-pty", () => ({ spawn: vi.fn() }));

const API_KEY = "tb_test_muse_sessions";
const CHAT = readFileSync(
  join(__dirname, "fixtures/providers/muse/1.5.5/conversation.jsonl"),
  "utf8",
);

/** Muse files its log by the UUIDv7's own day, and creates it as the session opens. */
function logPath(id: string): string {
  const ms = Number.parseInt(id.replace("-", "").slice(0, 12), 16);
  const day = new Date(ms).toISOString().slice(0, 10).split("-");
  return join(homedir(), ".local/share/muse/sessions", ...day, id, "session.jsonl");
}

function writeLog(id: string, projectPath: string, extra = ""): void {
  const metadata = {
    id: "m1",
    recorded_at: 1798321931028010,
    payload_type: "runtime.session.metadata",
    payload: { record: { workspace_root: projectPath } },
  };
  mkdirSync(dirname(logPath(id)), { recursive: true });
  writeFileSync(logPath(id), `${JSON.stringify(metadata)}\n${extra}`);
}

class FakeMuse implements AppServerTransport {
  pid = 4242;
  sent: any[] = [];
  resumeError: unknown = null;
  private lineCb: (line: string) => void = () => {};
  private exitCb: (code: number | null) => void = () => {};

  write(line: string): void {
    const msg = JSON.parse(line);
    this.sent.push(msg);
    if (msg.id === undefined || !msg.method) return;
    const { method, params } = msg;
    if (method === "session/start") writeLog(params.sessionId, params.workspaceRoots[0]);
    const body =
      method === "session/resume" && this.resumeError
        ? { error: this.resumeError }
        : { result: params?.sessionId ? { session: { sessionId: params.sessionId } } : {} };
    setImmediate(() => this.emit({ id: msg.id, ...body }));
  }
  onLine(cb: (line: string) => void): void {
    this.lineCb = cb;
  }
  onExit(cb: (code: number | null) => void): void {
    this.exitCb = cb;
  }
  kill(): void {
    this.exitCb(null);
  }
  emit(msg: Record<string, unknown>): void {
    this.lineCb(JSON.stringify({ jsonrpc: "2.0", ...msg }));
  }
}

let muse: FakeMuse;
let server: any;
let project: string;
const cleanups: (() => unknown)[] = [];

beforeEach(async () => {
  museExe = process.execPath;
  muse = new FakeMuse();
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "tb-muse-sessions-"))); // the server reports the long form of a Windows short path
  project = join(root, "project");
  mkdirSync(project);
  const { StreamerServer } = await import("../src/server");
  server = new StreamerServer({
    port: 0,
    apiKey: API_KEY,
    localNoAuth: false,
    verbose: false,
    disableDb: true,
    browseRoot: root,
    cacheDir: join(root, "cache"),
    scanProfiles: [],
    codexRoots: [],
  });
  server.ptyManager.options.spawnTransport = () => muse;
  await server.listen(0, { awaitReady: true });
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  await server.close();
});

async function api(method: string, path: string, body?: unknown) {
  const res = await fetch(`http://localhost:${server.port}${path}`, {
    method,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${API_KEY}` },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json()) as any };
}

const start = () => api("POST", "/api/sessions/start", { provider: "muse", path: "project" });

async function subscribe(sessionId: string): Promise<any[]> {
  const frames: any[] = [];
  const ws = new WebSocket(`ws://localhost:${server.port}/ws?key=${API_KEY}`);
  cleanups.push(() => ws.close());
  ws.on("message", (raw) => frames.push(JSON.parse(String(raw))));
  await new Promise((resolve) => ws.once("open", resolve));
  ws.send(JSON.stringify({ type: "subscribe_session", sessionId }));
  await vi.waitFor(() =>
    expect(server.sessionSubscribers.get(sessionId)?.size ?? 0).toBeGreaterThan(0),
  );
  return frames;
}

const chatEvents = (frames: any[]) =>
  frames
    .filter((f) => f.type === "conversation_events")
    .flatMap((f) => f.lines.map((l: string) => JSON.parse(l)));

/** Old enough that the resume collision probe reads the log as idle. */
function ageLog(id: string): void {
  const old = new Date(Date.now() - 3_600_000);
  utimesSync(logPath(id), old, old);
}

describe("Muse sessions over HTTP", () => {
  it("answers a start with a ready session, and serves it as an empty conversation", async () => {
    const started = await start();

    expect(started.status).toBe(200);
    expect(started.body.session).toMatchObject({ provider: "muse", status: "waiting_input" });

    const conv = await api("GET", `/api/conversations/${started.body.session.id}`);
    expect(conv.status).toBe(200);
    expect(conv.body.messages).toEqual([]);
  });

  it("streams the log live, and a refetch returns the same messages", async () => {
    const { id } = (await start()).body.session;
    const frames = await subscribe(id);

    appendFileSync(logPath(id), CHAT);

    await vi.waitFor(() => expect(chatEvents(frames).length).toBeGreaterThan(10), 10_000);
    const live = chatEvents(frames).map((e) => e.uuid);
    const conv = await api("GET", `/api/conversations/${id}?limit=200`);
    expect(conv.body.messages.map((m: any) => m.uuid)).toEqual(live);
    expect(conv.body.meta).toMatchObject({ provider: "muse", projectPath: project });
  });

  it("answers an approval card with the choice Muse offered", async () => {
    const { id } = (await start()).body.session;
    const frames = await subscribe(id);
    muse.emit({
      id: 900,
      method: "approval/request",
      params: {
        sessionId: id,
        approvalId: "ap-1",
        turnId: "turn-1",
        itemId: "item-1",
        toolCallId: "call_1",
        toolName: "bash",
        rawArgs: "{}",
        subject: { kind: "shell", command: "make deploy", workspaceRoot: project, stages: [] },
        currentRequirementId: { approvalId: "ap-1", sourceIndex: 0 },
        availableChoices: [
          { choiceId: "allow_once", label: "Allow once", decision: "approved", scope: "once" },
          { choiceId: "abort", label: "Reject", decision: "abort", scope: "once" },
        ],
      },
    });
    await vi.waitFor(() => expect(frames.some((f) => f.type === "permission")).toBe(true));
    const card = frames.find((f) => f.type === "permission");

    const answer = await api("POST", `/api/sessions/${id}/permission/answer`, {
      gateId: card.gateId,
      optionIndex: 1,
    });

    expect(answer.status).toBe(200);
    await vi.waitFor(() =>
      expect(muse.sent.find((m) => m.method === "approval/decide")?.params).toMatchObject({
        approvalId: "ap-1",
        choiceId: "abort",
      }),
    );
  });

  it("interrupts the turn when the app's Stop button posts Escape", async () => {
    const { id } = (await start()).body.session;
    muse.emit({
      method: "turn/started",
      params: { sessionId: id, turnId: "t1", turn: { id: "t1" } },
    });
    await vi.waitFor(() => expect(server.lastAgentChunkAt.has(id)).toBe(true));

    const stop = await api("POST", `/api/sessions/${id}/input`, { keys: "\x1b" });

    expect(stop.status).toBe(200);
    await vi.waitFor(() =>
      expect(muse.sent.find((m) => m.method === "turn/interrupt")?.params).toMatchObject({
        sessionId: id,
        turnId: "t1",
      }),
    );
  });

  it("resumes an ended session in the project its log names", async () => {
    const id = "01a2b457-016e-7000-8000-000000000002";
    writeLog(id, project, CHAT);
    ageLog(id);

    const resumed = await api("POST", "/api/sessions/resume", { sessionId: id });

    expect(resumed.status).toBe(201);
    expect(muse.sent.find((m) => m.method === "session/resume")?.params.sessionId).toBe(id);
    expect(server.sessionStore.getManaged(id)).toMatchObject({
      provider: "muse",
      projectPath: project,
    });
  });

  it.each([false, true])("409s a session another Muse holds open (force: %s)", async (force) => {
    const id = "01a2b457-016e-7000-8000-000000000003";
    writeLog(id, project, CHAT);
    ageLog(id);
    muse.resumeError = { code: -32021, message: "session in use" };

    const refused = await api("POST", "/api/sessions/resume", { sessionId: id, force });

    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      code: "CONVERSATION_BUSY",
      reasonCode: "MUSE_SESSION_ACTIVE",
      provider: "muse",
      canForce: false,
    });
    expect(server.sessionStore.getManaged(id)).toBeNull();
  });

  it("503s a start when Muse is not installed", async () => {
    museExe = null;
    const res = await start();
    expect(res.status).toBe(503);
    expect(res.body.code).toBe("PROVIDER_NOT_INSTALLED");
  });

  it("counts protocol events as agent activity, since there is no output", async () => {
    const { id } = (await start()).body.session;
    server.lastAgentChunkAt.delete(id);
    muse.emit({
      method: "turn/started",
      params: { sessionId: id, turnId: "t1", turn: { id: "t1" } },
    });
    await vi.waitFor(() => expect(server.lastAgentChunkAt.has(id)).toBe(true));
  });
});
