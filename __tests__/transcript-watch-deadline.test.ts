// The transcript watchers give up 120s after the SPAWN, but both providers
// create the transcript on the user's FIRST TURN — so what the deadline really
// races is human think time. Measured over a 20.5-day production log:
//
//   claude  21 fresh starts, 12 ever typed, gap from pty.ready to first input
//           3.6 4.3 5.1 8.4 12.3 12.3 15.9 19.5 61.7 72.5 275.7 405.7 s
//   codex    5 fresh starts,  3 ever typed, 60.2 75.6 86.8 s
//
// The two Claude sessions past 120s never emitted session.jsonl_wired.
//
// These drive SessionWatchers directly rather than through StreamerServer:
// once a server is listening in the same process, fs.watch stops delivering
// reliably (measured: 0 of 1 events on a plain tmpdir), which is what the
// "in vitest this sometimes misses" note in watch-for-jsonl.test.ts is about.
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "fs";
import { homedir, tmpdir } from "os";
import { join } from "path";
import { SessionWatchers, type SessionWatchersDeps } from "../src/session-watchers";

const SESSION_ID = "b1b1b1b1-0000-4000-8000-000000000001";

function claudeProjectsDir(projectPath: string): string {
  return join(homedir(), ".claude", "projects", projectPath.replace(/[^a-zA-Z0-9]/g, "-"));
}

describe("transcript watch deadline", () => {
  let projectPath: string;
  let codexRoot: string;
  let sessionFileMap: Map<string, string>;
  let managed: { startedAt: Date; promptCount: number; boundConversationId?: string };
  let session: { alive: boolean };
  let watchers: SessionWatchers;
  let tryWireProbes: number;

  beforeEach(() => {
    projectPath = mkdtempSync(join(tmpdir(), "tb-watch-deadline-proj-"));
    codexRoot = mkdtempSync(join(tmpdir(), "tb-watch-deadline-codex-"));
    sessionFileMap = new Map();
    managed = { startedAt: new Date(), promptCount: 0 };
    // Per test, not a shared flag: a watch that stays armed until its session
    // ends must see *its* session end, or it keeps polling into the next test.
    const live = { alive: true };
    session = live;
    tryWireProbes = 0;

    watchers = new SessionWatchers({
      ptyManager: { hasSession: () => live.alive },
      sessionStore: {
        getManaged: () => {
          tryWireProbes += 1;
          return managed;
        },
        listManaged: () => [],
        updateManaged: (_id: string, patch: Record<string, unknown>) =>
          Object.assign(managed, patch),
        get: () => null,
      },
      wsHub: { broadcast: () => {} },
      fileWatcher: { watch: () => {} },
      sessionFileMap,
      scannerManager: { markStaleOrDrop: () => {} },
      codexRoots: [codexRoot],
      cursorRoots: [],
      cache: () => null,
      projectsRepo: () => null,
      conversationsRepo: () => null,
      sessionsRepo: () => null,
      cacheMetadataRepo: () => null,
      managedSessionsRepo: () => null,
      findConversationByUuid: async () => null,
      broadcastConversationLines: () => {},
      ptyAttachedIds: () => new Set<string>(),
    } as unknown as SessionWatchersDeps);
  });

  afterEach(() => {
    session.alive = false;
    vi.useRealTimers();
    rmSync(claudeProjectsDir(projectPath), { recursive: true, force: true });
    rmSync(projectPath, { recursive: true, force: true });
    rmSync(codexRoot, { recursive: true, force: true });
  });

  // Only Date is faked, so fs.watch and the Codex poll keep running for real
  // and the assertions wait on actual filesystem work rather than tick counts.
  function jumpClock(ms: number): void {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(Date.now() + ms));
  }

  // Budget for a POSITIVE wait — "the watcher must bind this file". It bounds
  // fs.watch / poll latency, not any product deadline, so it is generous: on a
  // box under fs-event pressure (a full suite has just opened and closed
  // thousands of watch handles) a 2s budget expired while an idle box bound the
  // same file every time (#827). File parallelism raises that pressure again —
  // 5s expired once in a 61s parallel run. waitFor returns the moment the
  // value appears, so a larger budget costs nothing on a passing run. NEGATIVE
  // waits below ("must NOT bind") keep their own short budgets — there the
  // wait IS the test.
  const BIND_BUDGET_MS = 15_000;
  // Neighbor-write settle. tryWire only runs when fs.watch delivers, and
  // under a parallel suite that can take longer than the 300ms that was
  // enough on an idle box. Too short here and the overdue test writes our
  // own file while the watch is still open, then binds.
  const WATCH_SETTLE_MS = 1_000;

  async function waitFor<T>(read: () => T | undefined, budgetMs: number): Promise<T | undefined> {
    const until = performance.now() + budgetMs;
    while (performance.now() < until) {
      const value = read();
      if (value) return value;
      await new Promise((r) => setTimeout(r, 20));
    }
    return read();
  }

  // tryWire logs this exactly once, when it closes the watch. Waiting on it
  // (instead of a fixed settle after the neighbor write) is what stops the
  // overdue test writing our own file while fs.watch is still open — the
  // failure `expected '/var/folders/…' to be undefined` on Smoke (macos-latest).
  function captureExpiry(): () => string | undefined {
    let sessionId: string | undefined;
    const log = (
      watchers as unknown as {
        log: {
          warn: (msg: string, fields?: Record<string, unknown>, dest?: string) => void;
        };
      }
    ).log;
    const original = log.warn.bind(log);
    log.warn = (msg, fields, dest) => {
      if (fields?.event === "session.transcript_watch_expired") {
        sessionId = fields.sessionId as string;
      }
      original(msg, fields, dest);
    };
    return () => sessionId;
  }

  describe("watchForJsonl (Claude)", () => {
    it("wires {sessionId}.jsonl created five minutes after the spawn", async () => {
      watchers.watchForJsonl(SESSION_ID, projectPath);
      const jsonlPath = join(claudeProjectsDir(projectPath), `${SESSION_ID}.jsonl`);

      jumpClock(300_000);
      // The user finally sends their first prompt; Claude creates the transcript.
      writeFileSync(
        jsonlPath,
        `${JSON.stringify({ sessionId: SESSION_ID, cwd: projectPath, type: "user" })}\n`,
      );

      expect(await waitFor(() => sessionFileMap.get(SESSION_ID), BIND_BUDGET_MS)).toBe(jsonlPath);
    });

    it("survives a neighbouring session's write after the deadline, then binds", async () => {
      // The regression. fs.watch is armed on the whole PROJECT directory, not on
      // our one file, and one real project holds 406 transcripts. So any other
      // session writing its own JSONL fires tryWire for us. Before this fix that
      // callback found our file absent, saw the spawn-anchored deadline had
      // passed, and closed OUR watch for good — so the user's own first prompt,
      // whenever it came, bound nothing at all.
      watchers.watchForJsonl(SESSION_ID, projectPath);
      const dir = claudeProjectsDir(projectPath);
      const jsonlPath = join(dir, `${SESSION_ID}.jsonl`);

      jumpClock(300_000);
      // A different session in the same project writes its transcript. Our user
      // has still never typed, so promptCount stays 0 and our file cannot exist.
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "cccccccc-0000-4000-8000-00000000000c.jsonl"), "{}\n");
      // Let that event be delivered and processed before our own file appears.
      await new Promise((r) => setTimeout(r, WATCH_SETTLE_MS));

      managed.promptCount = 1;
      writeFileSync(
        jsonlPath,
        `${JSON.stringify({ sessionId: SESSION_ID, cwd: projectPath, type: "user" })}\n`,
      );

      expect(await waitFor(() => sessionFileMap.get(SESSION_ID), BIND_BUDGET_MS)).toBe(jsonlPath);
    });

    it("does give up once a session that HAS typed goes overdue", async () => {
      // The negative control: past the first turn the file is genuinely overdue,
      // so the deadline still ends the watch rather than running for the life of
      // the session. Without this, `prompts === 0` could be widened to "never
      // expire" and nothing would notice.
      const expired = captureExpiry();
      watchers.watchForJsonl(SESSION_ID, projectPath);
      const dir = claudeProjectsDir(projectPath);
      const jsonlPath = join(dir, `${SESSION_ID}.jsonl`);
      const probesAtArm = tryWireProbes;

      // The turn happens; the first callback after it observes the new
      // promptCount and re-arms the deadline from THAT moment. The transcript
      // never arrives.
      mkdirSync(dir, { recursive: true });
      managed.promptCount = 1;
      writeFileSync(join(dir, "dddddddd-0000-4000-8000-00000000000d.jsonl"), "{}\n");
      expect(
        await waitFor(() => (tryWireProbes > probesAtArm ? true : undefined), BIND_BUDGET_MS),
      ).toBe(true);

      // Now run past the re-armed deadline and let another event observe it.
      jumpClock(300_000);
      writeFileSync(join(dir, "eeeeeeee-0000-4000-8000-00000000000e.jsonl"), "{}\n");
      expect(await waitFor(expired, BIND_BUDGET_MS)).toBe(SESSION_ID);

      // The watch is closed now, so even our own file no longer binds.
      writeFileSync(
        jsonlPath,
        `${JSON.stringify({ sessionId: SESSION_ID, cwd: projectPath, type: "user" })}\n`,
      );

      expect(await waitFor(() => sessionFileMap.get(SESSION_ID), 800)).toBeUndefined();
    });

    it("still refuses to wire once the PTY is gone, however late the file lands", async () => {
      watchers.watchForJsonl(SESSION_ID, projectPath);
      const jsonlPath = join(claudeProjectsDir(projectPath), `${SESSION_ID}.jsonl`);
      session.alive = false;

      jumpClock(300_000);
      writeFileSync(
        jsonlPath,
        `${JSON.stringify({ sessionId: SESSION_ID, cwd: projectPath, type: "user" })}\n`,
      );

      expect(await waitFor(() => sessionFileMap.get(SESSION_ID), 500)).toBeUndefined();
    });
  });

  describe("watchForCodexRollout", () => {
    // The date dir the poller scans is derived from the real clock at arm time,
    // so it is pinned here rather than recomputed under the faked one. The
    // mtime is set to the faked "now" the 10s recency filter compares against.
    function writeRollout(codexSessionId: string, dirDate: Date): void {
      const dateDir = join(
        codexRoot,
        String(dirDate.getFullYear()),
        String(dirDate.getMonth() + 1).padStart(2, "0"),
        String(dirDate.getDate()).padStart(2, "0"),
      );
      mkdirSync(dateDir, { recursive: true });
      const created = new Date();
      const file = join(dateDir, `rollout-2026-01-01T00-00-00-${codexSessionId}.jsonl`);
      writeFileSync(
        file,
        `${JSON.stringify({
          timestamp: created.toISOString(),
          type: "session_meta",
          payload: {
            id: codexSessionId,
            session_id: codexSessionId,
            cwd: projectPath,
            timestamp: created.toISOString(),
          },
        })}\n`,
      );
      utimesSync(file, created, created);
    }

    it("binds a rollout written long after the spawn, once the user has typed", async () => {
      const dirDate = new Date();
      // No rollout on disk yet: Codex creates it on the first turn, so the
      // synchronous tryWire() finds nothing and the 250ms poll arms.
      watchers.watchForCodexRollout(SESSION_ID, projectPath);
      expect(managed.boundConversationId).toBeUndefined();

      jumpClock(300_000);
      managed.promptCount = 1;
      writeRollout("codex-late-rollout-id", dirDate);

      expect(await waitFor(() => managed.boundConversationId, BIND_BUDGET_MS)).toBe(
        "codex-late-rollout-id",
      );
    });

    // Real 250ms ticks must cross the faked deadline while promptCount is
    // still 0 — the old test jumped the clock and set the prompt before the
    // first tick ran, so it never exercised a poll that ran across the deadline.
    async function tickAcrossDeadline(): Promise<void> {
      const before = tryWireProbes;
      jumpClock(300_000);
      await waitFor(() => (tryWireProbes >= before + 3 ? true : undefined), BIND_BUDGET_MS);
    }

    it("keeps a never-prompted session armed past the deadline and binds on its first turn", async () => {
      const dirDate = new Date();
      watchers.watchForCodexRollout(SESSION_ID, projectPath);
      const expired = captureExpiry();

      await tickAcrossDeadline();
      // Nothing caused a rollout yet, so a poll that ran past the deadline
      // must not have given up (#883).
      expect(expired()).toBeUndefined();

      managed.promptCount = 1;
      writeRollout("codex-first-turn-after-deadline-id", dirDate);

      expect(await waitFor(() => managed.boundConversationId, BIND_BUDGET_MS)).toBe(
        "codex-first-turn-after-deadline-id",
      );
    });

    it("still gives up once a turn has run and produced no rollout for the whole deadline", async () => {
      const dirDate = new Date();
      watchers.watchForCodexRollout(SESSION_ID, projectPath);
      const expired = captureExpiry();
      const armedProbes = tryWireProbes;
      managed.promptCount = 1;
      // Let a poll tick see the prompt, so the deadline is re-armed from the turn.
      await waitFor(() => (tryWireProbes > armedProbes ? true : undefined), BIND_BUDGET_MS);

      jumpClock(300_000);
      expect(await waitFor(expired, BIND_BUDGET_MS)).toBe(SESSION_ID);

      writeRollout("codex-after-expiry-id", dirDate);
      expect(await waitFor(() => managed.boundConversationId, 800)).toBeUndefined();
    });

    // A prompt whose Enter was swallowed produces no rollout, so the watch
    // gives up. The next prompt is the one that creates the rollout: with the
    // poll gone for good that conversation was never bound, so it 404'd and
    // could not be resumed or forked.
    it("re-arms on the next prompt after giving up, and binds that turn's rollout", async () => {
      const dirDate = new Date();
      watchers.watchForCodexRollout(SESSION_ID, projectPath);
      const expired = captureExpiry();
      const armedProbes = tryWireProbes;
      managed.promptCount = 1;
      await waitFor(() => (tryWireProbes > armedProbes ? true : undefined), BIND_BUDGET_MS);
      jumpClock(300_000);
      expect(await waitFor(expired, BIND_BUDGET_MS)).toBe(SESSION_ID);
      // The poll keeps ticking while it waits, so it must not report again.
      const warn = vi.spyOn((watchers as unknown as { log: { warn: () => void } }).log, "warn");
      await new Promise((r) => setTimeout(r, 800));
      expect(warn).not.toHaveBeenCalled();

      managed.promptCount = 2;
      writeRollout("codex-second-prompt-id", dirDate);

      expect(await waitFor(() => managed.boundConversationId, BIND_BUDGET_MS)).toBe(
        "codex-second-prompt-id",
      );
    });
  });
});
