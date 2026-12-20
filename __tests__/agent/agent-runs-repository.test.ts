import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentRun,
  AgentRunsRepository,
  agentRunsFor,
} from "../../src/db/repositories/agent-runs.repository";
import { RuntimeStore } from "../../src/db/runtime-store";

let dir: string;
let store: RuntimeStore;
let repo: AgentRunsRepository;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tb-agent-runs-"));
  store = RuntimeStore.open(join(dir, "runtime.db"));
  repo = new AgentRunsRepository(store.getDatabase());
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function run(overrides: Partial<AgentRun> = {}): AgentRun {
  return {
    sessionId: "s1",
    conversationId: "s1",
    projectPath: "/work/app",
    flowName: "build-feature",
    flowVersion: null,
    workflowId: "session-s1",
    retryKey: "key-1",
    requestHash: "hash-1",
    status: "started",
    latestTurnId: null,
    latestEnding: null,
    firstMessage: null,
    definition: null,
    createdAt: 1_000,
    ...overrides,
  };
}

describe("AgentRunsRepository", () => {
  it("stores a run and reads it back by session and by retry key", () => {
    expect(repo.insert(run())).toBe(true);
    expect(repo.get("s1")).toEqual(run());
    expect(repo.findByRetryKey("key-1")).toEqual(run());
    expect(repo.findByRetryKey("other")).toBeNull();
  });

  it("finds a conversation's latest run, through every Resume", () => {
    const add = (sessionId: string, conversationId: string, createdAt: number) =>
      repo.insert(run({ sessionId, conversationId, createdAt, retryKey: sessionId }));
    const latest = (id: string) => repo.latestForConversation(id)?.sessionId;

    // "a" was resumed twice from itself, and the newer of those once more.
    add("a", "a", 4);
    expect(latest("a")).toBe("a");
    add("b", "a", 1);
    add("c", "a", 2);
    add("d", "c", 3);
    add("x", "x", 5);
    expect(["a", "b", "c", "d"].map(latest)).toEqual(["d", "b", "d", "d"]);
    expect(latest("none")).toBeUndefined();

    // A conversation with no run of its own is still found by the one that resumed it.
    add("e", "older", 6);
    expect(latest("older")).toBe("e");
  });

  it("skips a deleted latest session and keeps one that was ended without delete", () => {
    const add = (sessionId: string, conversationId: string, createdAt: number) =>
      repo.insert(run({ sessionId, conversationId, createdAt, retryKey: sessionId }));
    add("a", "a", 1);
    add("b", "a", 2);
    add("c", "b", 3);
    repo.recordStatus("c", "ended");

    const surviving = (present: string[]) =>
      repo.survivingLatestForConversation("a", (id) => present.includes(id))?.sessionId;

    expect(surviving(["a", "b", "c"])).toBe("c");
    expect(surviving(["a", "b"])).toBe("b");
    expect(surviving(["a"])).toBe("a");
  });

  it("lists the sessions still open and leaves out an ended one", () => {
    repo.insert(run());
    repo.insert(run({ sessionId: "s2", retryKey: "key-2" }));
    repo.recordStatus("s1", "ended");
    expect(repo.get("s1")?.status).toBe("ended");
    expect(repo.listOpen().map((r) => r.sessionId)).toEqual(["s2"]);
  });

  it("refuses a second run with the same retry key and keeps the first", () => {
    expect(repo.insert(run())).toBe(true);
    expect(repo.insert(run({ sessionId: "s2", requestHash: "hash-2" }))).toBe(false);
    expect(repo.get("s2")).toBeNull();
    expect(repo.findByRetryKey("key-1")?.sessionId).toBe("s1");
  });

  it("allows any number of runs without a retry key", () => {
    expect(repo.insert(run({ retryKey: null }))).toBe(true);
    expect(repo.insert(run({ sessionId: "s2", retryKey: null }))).toBe(true);
    expect(repo.get("s2")?.retryKey).toBeNull();
  });

  it("round-trips a definition and a first message", () => {
    const definition = { name: "mine", steps: [{ id: "a", role: "coder" }] };
    repo.insert(run({ definition, firstMessage: "build it", flowName: null }));
    expect(repo.get("s1")).toMatchObject({ definition, firstMessage: "build it", flowName: null });
  });

  it("removes a run, which frees its retry key", () => {
    repo.insert(run());
    repo.remove("s1");
    expect(repo.get("s1")).toBeNull();
    expect(repo.insert(run({ sessionId: "s2" }))).toBe(true);
  });

  it("records the latest run's turn and ending on its session only", () => {
    repo.insert(run());
    repo.insert(run({ sessionId: "s2", retryKey: "key-2" }));
    repo.recordEnding("s1", "turn_9", "stopped");
    expect(repo.get("s1")).toMatchObject({ latestTurnId: "turn_9", latestEnding: "stopped" });
    expect(repo.get("s2")).toMatchObject({ latestTurnId: null, latestEnding: null });
  });

  it("records a new run in flight, which clears the last run's ending", () => {
    repo.insert(run());
    repo.recordEnding("s1", "turn_8", "stopped");
    repo.recordTurn("s1", "turn_9");
    expect(repo.get("s1")).toMatchObject({ latestTurnId: "turn_9", latestEnding: null });
  });

  it("keeps an ending that arrived before its run was recorded", () => {
    repo.insert(run());
    repo.recordEnding("s1", "turn_9", "finished");
    repo.recordTurn("s1", "turn_9");
    expect(repo.get("s1")).toMatchObject({ latestTurnId: "turn_9", latestEnding: "finished" });
  });

  it("gives one repository per open runtime.db and none without one", () => {
    expect(agentRunsFor(null)).toBeNull();
    expect(agentRunsFor(store)).toBe(agentRunsFor(store));
  });
});
