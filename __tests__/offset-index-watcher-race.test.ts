import { appendFileSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { setImmediate as tick } from "timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConversationCache } from "../src/conversation-cache";
import { canonicalizeFilePath } from "../src/utils/canonicalizeFilePath";
import { splitCompleteLines } from "../src/utils/fileIdentity";

// The watcher's read and the index can disagree on where the file "ends":
// a backfill reads to EOF on its own clock, and a read can arrive while one is
// running. Each disagreement used to decline the read, and the caller answered
// a decline by dropping the index and rebuilding it from byte 0 — 25 full
// rebuilds in 15 minutes on one machine, one of them 14.8 s on an 84 MB file.

let dbDir: string;
let cache: ConversationCache;
let jsonlPath: string;
let convId: string;

function userLine(uuid: string, text = "x"): string {
  return JSON.stringify({
    type: "user",
    uuid,
    timestamp: "2026-01-01T00:00:00.000Z",
    sessionId: "sess",
    cwd: "/project",
    message: { role: "user", content: [{ type: "text", text }] },
  });
}

const size = () => statSync(jsonlPath).size;

/** Feed the watcher read [from, EOF) to extendMessageIndex, as onNewLineSpans does. */
function watcherRead(from: number): (number | null)[] | null {
  const buf = readFileSync(jsonlPath).subarray(from);
  const { spans, consumed } = splitCompleteLines(buf, from);
  return cache.extendMessageIndex(jsonlPath, spans, statSync(jsonlPath), from, from + consumed);
}

/** What server-wiring does with the result: a decline drops the index and rebuilds. */
function watcherReadAsWired(from: number): Promise<void> | null {
  const seqs = watcherRead(from);
  if (seqs !== null) return null;
  cache.deleteFileIndex(jsonlPath, convId);
  cache.clearIndexParseState(jsonlPath);
  return cache.backfillIndex(jsonlPath);
}

const uuids = () => cache.getMessageIndexWindow(convId, 0, 1_000_000).map((r) => r.uuid);
const indexes = () => cache.getMessageIndexWindow(convId, 0, 1_000_000).map((r) => r.message_index);

beforeEach(() => {
  dbDir = join(tmpdir(), `offset-race-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dbDir, { recursive: true });
  cache = ConversationCache.open(join(dbDir, "cache.db"));
  jsonlPath = join(dbDir, "the-conv-id.jsonl");
  convId = ConversationCache.conversationIdForFile(jsonlPath);
  cache
    .getDatabase()
    .prepare(
      "INSERT INTO conversation_meta (id, file_path, provider, message_count, updated_at) VALUES (?, ?, 'claude-code', 1, 1)",
    )
    .run("the-conv-id", canonicalizeFilePath(jsonlPath));
});

afterEach(() => {
  cache.close();
  rmSync(dbDir, { recursive: true, force: true });
});

describe("offset index: watcher reads that disagree with the index", () => {
  it("a read during an in-flight backfill leaves the backfill's rows alone", async () => {
    // Big enough for several 256 KB backfill chunks, so the walk has written
    // rows before the watcher read lands.
    const lines = Array.from({ length: 4000 }, (_, i) => userLine(`m${i}`, "p".repeat(300)));
    writeFileSync(jsonlPath, `${lines.join("\n")}\n`);
    const watcherOffset = size();

    const backfill = cache.backfillIndex(jsonlPath);
    while (cache.getIndexedMessageCount(convId) === 0) await tick();

    appendFileSync(jsonlPath, `${userLine("late")}\n`);
    const rebuild = watcherReadAsWired(watcherOffset);
    await backfill;
    await rebuild;

    expect(cache.getIndexedMessageCount(convId)).toBe(4001);
    expect(indexes()).toEqual(Array.from({ length: 4001 }, (_, i) => i));
    expect(uuids().at(-1)).toBe("late");
  });

  it("a read that starts before the index's end skips the lines already indexed", async () => {
    writeFileSync(jsonlPath, `${userLine("a")}\n`);
    const watcherOffset = size();
    // The backfill saw "b" before the watcher did.
    appendFileSync(jsonlPath, `${userLine("b")}\n`);
    await cache.backfillIndex(jsonlPath);
    appendFileSync(jsonlPath, `${userLine("c")}\n`);

    const seqs = watcherRead(watcherOffset);

    expect(seqs).toEqual([null, 2]);
    expect(uuids()).toEqual(["a", "b", "c"]);
    expect(cache.getFileState(jsonlPath)?.byte_offset).toBe(size());
  });

  it("a read the index already covers writes nothing", async () => {
    writeFileSync(jsonlPath, `${userLine("a")}\n`);
    const aEnd = size();
    appendFileSync(jsonlPath, `${userLine("b")}\n`);
    await cache.backfillIndex(jsonlPath);
    const before = cache.getFileState(jsonlPath);

    const { spans, consumed } = splitCompleteLines(readFileSync(jsonlPath).subarray(0, aEnd), 0);
    const seqs = cache.extendMessageIndex(jsonlPath, spans, statSync(jsonlPath), 0, consumed);

    expect(seqs).toEqual([null]);
    expect(uuids()).toEqual(["a", "b"]);
    expect(cache.getFileState(jsonlPath)?.byte_offset).toBe(before?.byte_offset);
  });

  it("a read that starts after the index's end indexes the skipped lines first", async () => {
    writeFileSync(jsonlPath, `${userLine("a")}\n`);
    await cache.backfillIndex(jsonlPath);
    // "b" landed while the watcher was not reading this file.
    appendFileSync(jsonlPath, `${userLine("b")}\n`);
    const watcherOffset = size();
    appendFileSync(jsonlPath, `${userLine("c")}\n`);

    const seqs = watcherRead(watcherOffset);

    expect(seqs).toEqual([2]);
    expect(uuids()).toEqual(["a", "b", "c"]);
    expect(indexes()).toEqual([0, 1, 2]);
  });

  it("still declines a skipped stretch too large to read inline", async () => {
    writeFileSync(jsonlPath, `${userLine("a")}\n`);
    await cache.backfillIndex(jsonlPath);
    const before = cache.getFileState(jsonlPath);
    const big = Array.from({ length: 5000 }, (_, i) => userLine(`g${i}`, "p".repeat(300)));
    appendFileSync(jsonlPath, `${big.join("\n")}\n`);
    const watcherOffset = size();
    appendFileSync(jsonlPath, `${userLine("c")}\n`);

    expect(watcherRead(watcherOffset)).toBeNull();
    expect(cache.getFileState(jsonlPath)?.byte_offset).toBe(before?.byte_offset);
  });
});
