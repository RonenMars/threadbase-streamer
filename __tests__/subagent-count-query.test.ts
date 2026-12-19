import { mkdirSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ConversationCache } from "../src/conversation-cache";
import { canonicalizeFilePath } from "../src/utils/canonicalizeFilePath";

// Mobile polls `?parent=<id>&limit=1` every 15 s per open conversation screen,
// so the parent lookup and the sub-agent stat check run on every poll.
let dbDir: string;
let cache: ConversationCache;

beforeEach(() => {
  dbDir = join(tmpdir(), `subagent-count-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dbDir, { recursive: true });
  cache = ConversationCache.open(join(dbDir, "cache.db"));
});

afterEach(() => {
  cache.close();
  rmSync(dbDir, { recursive: true, force: true });
});

describe("?parent= lookup", () => {
  it("seeks parent_conversation_id by index instead of scanning conversation_meta", () => {
    const plan = cache
      .getDatabase()
      .prepare(
        "EXPLAIN QUERY PLAN SELECT id FROM conversation_meta WHERE is_subagent = 1 AND parent_conversation_id = ?",
      )
      .all("p") as Array<{ detail: string }>;
    const detail = plan.map((r) => r.detail).join("\n");
    expect(detail).toMatch(/USING (COVERING )?INDEX \S+ \(parent_conversation_id=\?\)/);
  });
});

describe("getFileStat()", () => {
  const BASE = {
    projectPath: "/p",
    projectName: "p",
    title: "t",
    messageCount: 1,
    lastActivity: "2026-12-18T00:00:00.000Z",
  };

  it("returns one file's stored stat, and undefined for an unknown or stat-less path", () => {
    const filePath = join(dbDir, "child.jsonl");
    writeFileSync(filePath, '{"role":"user"}\n');
    const s = statSync(filePath);
    cache.upsertFromScannerMeta([
      { ...BASE, id: "child", sessionId: "child", filePath },
      { ...BASE, id: "gone", sessionId: "gone", filePath: "/nonexistent/gone.jsonl" },
    ] as never);

    expect(cache.getFileStat(canonicalizeFilePath(filePath))).toEqual({
      mtimeMs: s.mtimeMs,
      size: s.size,
    });
    expect(cache.getFileStat("/nonexistent/gone.jsonl")).toBeUndefined();
    expect(cache.getFileStat("/never/seen.jsonl")).toBeUndefined();
  });
});
