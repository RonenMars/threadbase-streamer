// Grok Build binds the explicit `--session-id` under grokRoots, not Cursor's
// late-bound run id. Kept beside cursor-transcript-bind.test.ts so the Claude
// fs.watch deadline suite is not under extra poll pressure.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { SessionWatchers, type SessionWatchersDeps } from "../src/session-watchers";

const SESSION_ID = "g1g1g1g1-0000-4000-8000-000000000001";
const BIND_BUDGET_MS = 15_000;

const userLine = JSON.stringify({
  role: "user",
  message: { content: [{ type: "text", text: "hello from grok" }] },
});

describe("watchForGrokTranscript", () => {
  let projectPath: string;
  let grokRoot: string;
  let sessionFileMap: Map<string, string>;
  let managed: { startedAt: Date; promptCount: number; boundConversationId?: string };
  let hasSession: boolean;
  let watchers: SessionWatchers;
  let broadcasts: { lines: string[]; seqs?: (number | null)[] | null }[];

  beforeEach(() => {
    projectPath = mkdtempSync(join(tmpdir(), "tb-grok-bind-proj-"));
    grokRoot = mkdtempSync(join(tmpdir(), "tb-grok-bind-root-"));
    sessionFileMap = new Map();
    managed = { startedAt: new Date(), promptCount: 0 };
    hasSession = true;
    broadcasts = [];

    watchers = new SessionWatchers({
      ptyManager: { hasSession: () => hasSession },
      sessionStore: {
        getManaged: () => managed,
        listManaged: () => [],
        updateManaged: (_id: string, patch: Record<string, unknown>) =>
          Object.assign(managed, patch),
        get: () => null,
      },
      wsHub: { broadcast: () => {} },
      fileWatcher: { watch: () => {} },
      sessionFileMap,
      scannerManager: { markStaleOrDrop: () => {} },
      codexRoots: [],
      cursorRoots: [],
      grokRoots: [grokRoot],
      cache: () => null,
      projectsRepo: () => null,
      conversationsRepo: () => null,
      sessionsRepo: () => null,
      cacheMetadataRepo: () => null,
      managedSessionsRepo: () => null,
      findConversationByUuid: async () => null,
      broadcastConversationLines: (_id: string, lines: string[], seqs?: (number | null)[] | null) =>
        broadcasts.push({ lines, seqs }),
      ptyAttachedIds: () => new Set<string>(),
    } as unknown as SessionWatchersDeps);
  });

  afterEach(() => {
    hasSession = false;
    vi.useRealTimers();
    rmSync(projectPath, { recursive: true, force: true });
    rmSync(grokRoot, { recursive: true, force: true });
  });

  function jumpClock(ms: number): void {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(Date.now() + ms));
  }

  async function waitFor<T>(read: () => T | undefined, budgetMs: number): Promise<T | undefined> {
    const until = performance.now() + budgetMs;
    while (performance.now() < until) {
      const value = read();
      if (value) return value;
      await new Promise((r) => setTimeout(r, 20));
    }
    return read();
  }

  function writeGrokTranscript(sessionId: string, body: string): string {
    const file = join(
      grokRoot,
      "agent-host",
      "projects",
      "tmp-work",
      "agent-transcripts",
      sessionId,
      `${sessionId}.jsonl`,
    );
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, body);
    return file;
  }

  it("binds the explicit session-id transcript after the first turn", async () => {
    watchers.watchForGrokTranscript(SESSION_ID, projectPath);
    expect(managed.boundConversationId).toBeUndefined();

    jumpClock(300_000);
    managed.promptCount = 1;
    const file = writeGrokTranscript(SESSION_ID, `${userLine}\n`);

    expect(await waitFor(() => managed.boundConversationId, BIND_BUDGET_MS)).toBe(SESSION_ID);
    expect(sessionFileMap.get(SESSION_ID)).toBe(file);
  });

  it("does not bind a Cursor-layout transcript outside grokRoots", async () => {
    watchers.watchForGrokTranscript(SESSION_ID, projectPath);
    managed.promptCount = 1;
    const cursorRoot = mkdtempSync(join(tmpdir(), "tb-grok-not-cursor-"));
    const file = join(
      cursorRoot,
      "tmp-work",
      "agent-transcripts",
      SESSION_ID,
      `${SESSION_ID}.jsonl`,
    );
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, `${userLine}\n`);
    try {
      await new Promise((r) => setTimeout(r, 400));
      expect(managed.boundConversationId).toBeUndefined();
      expect(sessionFileMap.get(SESSION_ID)).toBeUndefined();
    } finally {
      rmSync(cursorRoot, { recursive: true, force: true });
    }
  });

  it("replays bound lines with seqs numbered like the offset index", async () => {
    watchers.watchForGrokTranscript(SESSION_ID, projectPath);
    managed.promptCount = 1;
    const same = JSON.stringify({
      role: "user",
      message: { content: [{ type: "text", text: "continue" }] },
    });
    writeGrokTranscript(
      SESSION_ID,
      `${[same, JSON.stringify({ type: "turn_ended", status: "success" }), same].join("\n")}\n`,
    );

    expect(await waitFor(() => managed.boundConversationId, BIND_BUDGET_MS)).toBe(SESSION_ID);
    expect(broadcasts.at(-1)?.seqs).toEqual([0, null, 1]);
  });
});
