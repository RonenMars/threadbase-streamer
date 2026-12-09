import {
  ClientMessageIds,
  isTypedUserPrompt,
  readClientMessageId,
} from "../src/services/sessions/clientMessageIds";

// Shapes copied from a real Claude Code transcript (field combinations only).
const typed = (uuid: string, text: string) =>
  JSON.stringify({
    type: "user",
    uuid,
    origin: { kind: "human" },
    promptSource: "typed",
    message: { role: "user", content: text },
  });
const interrupt = JSON.stringify({
  type: "user",
  uuid: "int",
  origin: null,
  message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] },
});
const toolResult = JSON.stringify({
  type: "user",
  uuid: "tr",
  toolUseResult: { stdout: "" },
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
});
const peer = JSON.stringify({
  type: "user",
  uuid: "peer",
  isMeta: true,
  origin: { kind: "peer" },
  promptSource: "system",
  message: { role: "user", content: "Another Claude session sent…" },
});
const taskNote = JSON.stringify({
  type: "user",
  uuid: "task",
  origin: { kind: "task-notification" },
  promptSource: "system",
  message: { role: "user", content: "<task-notification>…" },
});
const assistant = JSON.stringify({
  type: "assistant",
  uuid: "a1",
  message: { role: "assistant", content: [] },
});

describe("readClientMessageId", () => {
  it("is optional and rejects a malformed value", () => {
    expect(readClientMessageId({})).toBeUndefined();
    expect(readClientMessageId({ clientMessageId: "abc" })).toBe("abc");
    expect(() => readClientMessageId({ clientMessageId: "" })).toThrow();
    expect(() => readClientMessageId({ clientMessageId: 5 })).toThrow();
    expect(() => readClientMessageId({ clientMessageId: "x".repeat(201) })).toThrow();
  });
});

describe("isTypedUserPrompt", () => {
  it("accepts typed prompts and the pre-origin plain-string shape", () => {
    expect(isTypedUserPrompt(JSON.parse(typed("u", "hi")))).toBe(true);
    expect(isTypedUserPrompt({ type: "user", message: { content: "hi" } })).toBe(true);
  });

  it("rejects interrupts, tool results, peers, task notifications, compactions and wrappers", () => {
    for (const line of [interrupt, toolResult, peer, taskNote, assistant]) {
      expect(isTypedUserPrompt(JSON.parse(line))).toBe(false);
    }
    expect(
      isTypedUserPrompt({ type: "user", isCompactSummary: true, message: { content: "s" } }),
    ).toBe(false);
    expect(
      isTypedUserPrompt({ type: "user", message: { content: "<bash-input>ls</bash-input>" } }),
    ).toBe(false);
    expect(
      isTypedUserPrompt({
        type: "user",
        isSidechain: true,
        origin: { kind: "human" },
        message: { content: "x" },
      }),
    ).toBe(false);
  });
});

describe("ClientMessageIds", () => {
  it("tags the next typed prompt, skipping lines that are not one", () => {
    const ids = new ClientMessageIds();
    ids.enqueue("s1", "cid-1");
    const out = ids.tag("s1", [
      interrupt,
      toolResult,
      peer,
      taskNote,
      typed("u1", "connectedI connected"),
    ]);

    expect(out.slice(0, 4)).toEqual([interrupt, toolResult, peer, taskNote]);
    expect(JSON.parse(out[4]).clientMessageId).toBe("cid-1");
    expect(ids.forUuid("u1")).toBe("cid-1");
  });

  it("hands ids out in send order, one per prompt, and only within the session", () => {
    const ids = new ClientMessageIds();
    ids.enqueue("s1", "cid-1");
    ids.enqueue("s1", "cid-2");

    expect(ids.tag("s2", [typed("x", "other")])).toEqual([typed("x", "other")]);
    const out = ids.tag("s1", [typed("u1", "a"), typed("u2", "b"), typed("u3", "c")]);
    expect(out.map((l) => JSON.parse(l).clientMessageId)).toEqual(["cid-1", "cid-2", undefined]);
  });

  it("keeps at most 8 pending ids per session, dropping the oldest", () => {
    const ids = new ClientMessageIds();
    for (let i = 1; i <= 9; i++) ids.enqueue("s1", `cid-${i}`);
    expect(JSON.parse(ids.tag("s1", [typed("u1", "a")])[0]).clientMessageId).toBe("cid-2");
  });

  it("drops a session's pending ids on clear", () => {
    const ids = new ClientMessageIds();
    ids.enqueue("s1", "cid-1");
    ids.clear("s1");
    expect(JSON.parse(ids.tag("s1", [typed("u1", "a")])[0]).clientMessageId).toBeUndefined();
  });
});
