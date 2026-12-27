import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "fs";
import { homedir, tmpdir } from "os";
import { dirname, join } from "path";
import { toClientConversationLines } from "../src/utils/codexConversationLine";
import {
  classifyMuseLine,
  findMuseLog,
  readMuseConversation,
} from "../src/utils/museConversationLine";

const FIXTURE = join(__dirname, "fixtures/providers/muse/1.5.5/conversation.jsonl");
const lines = readFileSync(FIXTURE, "utf8").split("\n").filter(Boolean);
/** 2026-12-26T23:xx UTC; the UUIDv7 stem is what names the day folder. */
const ID = "01a2b457-016e-7000-8000-000000000001";

function seedLog(day: string, root = join(homedir(), ".local", "share", "muse")): string {
  const file = join(root, "sessions", ...day.split("-"), ID, "session.jsonl");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${lines.join("\n")}\n`);
  return file;
}

const record = (payload_type: string, payload: unknown) =>
  JSON.stringify({ id: "r1", recorded_at: 1798321931028010, payload_type, payload });

describe("classifyMuseLine", () => {
  it("knows every record kind the captured logs hold", () => {
    expect(lines.map(classifyMuseLine).filter((r) => r.kind === "unknown")).toEqual([]);
  });

  it("turns prompts, replies and tool use into Claude-shaped lines, in order", () => {
    const out = lines
      .map(classifyMuseLine)
      .flatMap((r) => (r.kind === "message" ? [JSON.parse(r.line)] : []));

    expect(out[0]).toMatchObject({
      type: "user",
      timestamp: expect.stringMatching(/^2026-12-26T/),
      message: {
        role: "user",
        content: [{ type: "text", text: "Reply with exactly the word PONG and nothing else." }],
      },
    });
    expect(out[1].message).toEqual({
      role: "assistant",
      content: [{ type: "text", text: "PONG" }],
    });
    // Prompt, commentary, tool call, tool result, reply.
    expect(out.slice(2, 7).map((l) => [l.type, l.message.content[0].type])).toEqual([
      ["user", "text"],
      ["assistant", "text"],
      ["assistant", "tool_use"],
      ["user", "tool_result"],
      ["assistant", "text"],
    ]);
    expect(out[4].message.content[0]).toMatchObject({
      name: "bash",
      input: { command: "touch allowed.txt" },
    });
    expect(out[5].message.content[0].tool_use_id).toBe(out[4].message.content[0].id);
    expect(new Set(out.map((l) => l.uuid)).size).toBe(out.length);
  });

  it("shows a command's output, and marks a failed one", () => {
    const text = JSON.stringify({ exit_code: 2, output: "no such file\n" });
    const result = classifyMuseLine(
      record("runtime.session", {
        kind: "run",
        event: { kind: "tool_result_batch_committed", results: [{ tool_call_id: "c1", text }] },
      }),
    );
    expect(result.kind === "message" && JSON.parse(result.line).message.content).toEqual([
      { type: "tool_result", tool_use_id: "c1", content: "no such file\n", is_error: true },
    ]);
  });

  it("ignores input that is not a chat prompt in the main conversation", () => {
    const refill_blocks = [{ kind: "text", text: "hidden" }];
    for (const over of [{ surface: "child" }, { semantic_kind: { kind: "reminder" } }]) {
      const payload = { surface: "main", semantic_kind: { kind: "chat" }, refill_blocks, ...over };
      expect(classifyMuseLine(record("runtime.user_intent.accepted", payload)).kind).toBe(
        "ignored",
      );
    }
  });

  it.each([
    ["not JSON", "{"],
    ["a record family it has never seen", record("holograms.started", {})],
    [
      "a run event it has never seen",
      record("runtime.session", { kind: "run", event: { kind: "x" } }),
    ],
    [
      "a reply whose text moved",
      record("runtime.session", {
        kind: "run",
        event: { kind: "assistant_message_committed", body: "hi" },
      }),
    ],
    [
      "a reply with no record id",
      JSON.stringify({
        recorded_at: 1798321931028010,
        payload_type: "runtime.session",
        payload: { kind: "run", event: { kind: "assistant_message_committed", text: "hi" } },
      }),
    ],
    [
      "a tool result with no call id",
      record("runtime.session", {
        kind: "run",
        event: { kind: "tool_result_batch_committed", results: [{ text: "ok" }] },
      }),
    ],
    [
      "a prompt whose blocks moved",
      record("runtime.user_intent.accepted", { surface: "main", semantic_kind: { kind: "chat" } }),
    ],
  ])("reports %s as unknown", (_name, line) => {
    expect(classifyMuseLine(line).kind).toBe("unknown");
  });
});

describe("live lines", () => {
  it("sends the same live lines however the watcher splits the file", () => {
    // One framing line can be a whole read, and it must not reach the client raw.
    expect(lines.flatMap((l) => toClientConversationLines([l]).lines)).toEqual(
      toClientConversationLines(lines).lines,
    );
  });

  it("sends only chat to clients, keeping seqs parallel", () => {
    const { lines: out, seqs } = toClientConversationLines(
      lines,
      lines.map(() => null),
    );
    expect(out.length).toBe(lines.filter((l) => classifyMuseLine(l).kind === "message").length);
    expect(out.length).toBeGreaterThan(10);
    expect(seqs).toHaveLength(out.length);
  });
});

describe("findMuseLog", () => {
  it.each(["2026-12-25", "2026-12-26", "2026-12-27"])("finds a log filed under %s", (day) => {
    const root = mkdtempSync(join(tmpdir(), "muse-home-"));
    vi.stubEnv("XDG_DATA_HOME", root);
    const file = seedLog(day, join(root, "muse"));
    expect(findMuseLog(ID)).toBe(file);
    vi.unstubAllEnvs();
  });

  it("is null for a missing log and for an id Muse could not have made", () => {
    expect(findMuseLog("01a2b457-016e-7000-8000-00000000ffff")).toBeNull();
    expect(findMuseLog("5f0c1c5e-6a3b-4c55-9c39-2f6d6b2b9f10")).toBeNull();
    expect(findMuseLog("../../../etc/passwd")).toBeNull();
  });
});

describe("readMuseConversation", () => {
  it("serves the same messages the live path sends", async () => {
    const file = seedLog("2026-12-26");
    const conv = await readMuseConversation(ID);
    const live = toClientConversationLines(lines).lines.map((l) => JSON.parse(l));

    expect(conv).toMatchObject({
      id: ID,
      sessionId: ID,
      filePath: file,
      provider: "muse",
      projectPath: "/workspace/demo",
      projectName: "demo",
      messageCount: live.length,
    });
    expect(conv?.messages.map((m) => [m.uuid, m.role, m.timestamp])).toEqual(
      live.map((l) => [l.uuid, l.type, l.timestamp]),
    );
    expect(conv?.timestamp).toBe(live.at(-1).timestamp);
  });

  it("is null when there is no log", async () => {
    expect(await readMuseConversation("01a2b457-016e-7000-8000-00000000ffff")).toBeNull();
  });
});
