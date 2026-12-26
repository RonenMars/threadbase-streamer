// __tests__/agent/conversation-writer.test.ts
import { appendFile, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type ConversationWriter,
  createConversationWriter,
} from "../../src/agent/conversation-writer";

describe("ConversationWriter", () => {
  let dir: string;
  let writer: ConversationWriter;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "tb-jsonl-"));
    writer = createConversationWriter({ baseDir: dir });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("writes a JSON line per assistant turn", async () => {
    await writer.appendAssistantTurn({
      sessionId: "sess_1",
      turnId: "turn_1",
      content: "hello world",
    });
    const file = join(dir, "sess_1.jsonl");
    const text = await readFile(file, "utf8");
    expect(text.trim().split("\n")).toHaveLength(1);
    const parsed = JSON.parse(text.trim());
    expect(parsed.role).toBe("assistant");
    expect(parsed.content).toBe("hello world");
    expect(parsed.turnId).toBe("turn_1");
    expect(typeof parsed.timestamp).toBe("number");
  });

  it("appends multiple turns to the same file", async () => {
    await writer.appendAssistantTurn({
      sessionId: "sess_2",
      turnId: "t1",
      content: "a",
    });
    await writer.appendAssistantTurn({
      sessionId: "sess_2",
      turnId: "t2",
      content: "b",
    });
    const text = await readFile(join(dir, "sess_2.jsonl"), "utf8");
    const lines = text.trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]).turnId).toBe("t1");
    expect(JSON.parse(lines[1]).turnId).toBe("t2");
  });

  it("carries reviewerOverruled when set", async () => {
    await writer.appendAssistantTurn({
      sessionId: "sess_3",
      turnId: "t",
      content: "answer",
      reviewerOverruled: true,
    });
    const parsed = JSON.parse((await readFile(join(dir, "sess_3.jsonl"), "utf8")).trim());
    expect(parsed.reviewerOverruled).toBe(true);
  });

  it("creates the directory if it does not exist", async () => {
    const nested = join(dir, "deep", "nest");
    const w = createConversationWriter({ baseDir: nested });
    await w.appendAssistantTurn({ sessionId: "x", turnId: "y", content: "z" });
    const s = await stat(join(nested, "x.jsonl"));
    expect(s.isFile()).toBe(true);
  });

  it("escapes newlines and quotes safely", async () => {
    await writer.appendAssistantTurn({
      sessionId: "sess_e",
      turnId: "t",
      content: 'has "quotes"\nand a newline',
    });
    const text = await readFile(join(dir, "sess_e.jsonl"), "utf8");
    // The file must still be valid JSONL — one line, one JSON object.
    const lines = text.trim().split("\n");
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]);
    expect(parsed.content).toContain("newline");
  });

  it("rejects an empty content with a clear error (do not write empty assistant turns)", async () => {
    await expect(
      writer.appendAssistantTurn({ sessionId: "s", turnId: "t", content: "" }),
    ).rejects.toThrow(/empty/i);
  });

  it("reads back user and assistant turns in order", async () => {
    await writer.appendUserTurn({
      sessionId: "r",
      turnId: "t1",
      content: "question",
      timestamp: 1,
    });
    await writer.appendAssistantTurn({ sessionId: "r", turnId: "t1", content: "answer" });
    const turns = await writer.readTurns("r");
    expect(turns.map((t) => [t.role, t.turnId, t.content])).toEqual([
      ["user", "t1", "question"],
      ["assistant", "t1", "answer"],
    ]);
  });

  it("puts a prompt before its answer even when the answer was written first", async () => {
    await writer.appendAssistantTurn({ sessionId: "o", turnId: "t1", content: "answer" });
    await writer.appendUserTurn({
      sessionId: "o",
      turnId: "t1",
      content: "question",
      timestamp: 1,
    });
    expect((await writer.readTurns("o")).map((t) => t.role)).toEqual(["user", "assistant"]);
  });

  it("writes a failed turn as a flagged assistant record holding the reason", async () => {
    await writer.appendFailedTurn({ sessionId: "f", turnId: "t1", reason: "worker crashed" });
    const parsed = JSON.parse((await readFile(join(dir, "f.jsonl"), "utf8")).trim());
    expect(parsed).toMatchObject({
      role: "assistant",
      turnId: "t1",
      content: "worker crashed",
      failed: true,
    });
    expect(typeof parsed.timestamp).toBe("number");
  });

  it("reads a failed turn back after its prompt, flagged", async () => {
    await writer.appendUserTurn({ sessionId: "fr", turnId: "t1", content: "q", timestamp: 1 });
    await writer.appendFailedTurn({ sessionId: "fr", turnId: "t1", reason: "boom" });
    const turns = await writer.readTurns("fr");
    expect(turns.map((t) => [t.role, t.content, t.failed])).toEqual([
      ["user", "q", undefined],
      ["assistant", "boom", true],
    ]);
  });

  it("reads a transcript without failed records exactly as before", async () => {
    await appendFile(
      join(dir, "old.jsonl"),
      '{"role":"user","turnId":"t1","content":"q","timestamp":1}\n' +
        '{"role":"assistant","turnId":"t1","content":"a","timestamp":2}\n',
    );
    expect(await writer.readTurns("old")).toEqual([
      { role: "user", turnId: "t1", content: "q", timestamp: 1 },
      { role: "assistant", turnId: "t1", content: "a", timestamp: 2 },
    ]);
  });

  it("reads nothing for a session with no file", async () => {
    expect(await writer.readTurns("never")).toEqual([]);
  });

  it("skips lines that are not a turn", async () => {
    await writer.appendAssistantTurn({ sessionId: "m", turnId: "t", content: "kept" });
    await appendFile(join(dir, "m.jsonl"), '{"type":"summary"}\nnull\n{"role":"assist');
    expect((await writer.readTurns("m")).map((t) => t.content)).toEqual(["kept"]);
  });

  it("stops reading a deleted transcript and keeps its data", async () => {
    await writer.appendAssistantTurn({ sessionId: "d", turnId: "t", content: "kept on disk" });
    writer.softDelete("d");
    expect(await writer.readTurns("d")).toEqual([]);
    expect(await readFile(join(dir, "d.jsonl.deleted"), "utf8")).toContain("kept on disk");
    expect(() => writer.softDelete("d")).not.toThrow();
  });

  it("does not read outside its directory", async () => {
    const outer = createConversationWriter({ baseDir: dir });
    await outer.appendAssistantTurn({ sessionId: "secret", turnId: "t", content: "outside" });
    const inner = createConversationWriter({ baseDir: join(dir, "inner") });
    expect(await inner.readTurns("../secret")).toEqual([]);
  });
});
