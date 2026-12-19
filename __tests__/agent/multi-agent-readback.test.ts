// A multi-agent session read back over REST (#1337), through a real server.
// Only the Temporal client is faked: progress events arrive as the worker sends them.
import crypto from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("../../src/agent/agent-client", () => ({
  createAgentClient: () => ({
    startSession: async () => "wf",
    sendUserInput: async () => undefined,
    sendGateAnswer: async () => undefined,
    endSession: async () => undefined,
    getSessionStage: async () => "done",
  }),
}));
vi.mock("../../src/process-discovery", () => ({
  discoverClaudeProcesses: vi.fn().mockReturnValue([]),
}));

import { StreamerServer } from "../../src/server";

const API_KEY = "tb_test_key_agent_readback";
const SECRET = "readback-secret";

describe("multi-agent session read-back", () => {
  let server: StreamerServer;
  let baseUrl: string;
  let tmpBase: string;

  const api = async (path: string, body?: object) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method: body ? "POST" : "GET",
      headers: { Authorization: `Bearer ${API_KEY}`, "content-type": "application/json" },
      ...(body && { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: (await res.json()) as any };
  };

  let seq = 0;
  const progress = async (sessionId: string, turnId: string, fields: object) => {
    const timestamp = Math.floor(Date.now() / 1000);
    const raw = JSON.stringify({
      sessionId,
      turnId,
      eventId: `evt_${++seq}`,
      seq,
      timestamp,
      ...fields,
    });
    const res = await fetch(`${baseUrl}/internal/sessions/${sessionId}/progress`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-timestamp": String(timestamp),
        "x-progress-signature": crypto
          .createHmac("sha256", SECRET)
          .update(`${timestamp}.${raw}`)
          .digest("hex"),
      },
      body: raw,
    });
    expect(res.status).toBe(200);
  };

  beforeAll(async () => {
    tmpBase = mkdtempSync(join(tmpdir(), "threadbase-agent-readback-"));
    mkdirSync(join(tmpBase, "projects"), { recursive: true });
    vi.stubEnv("MULTI_AGENT_FLOW", "true");
    vi.stubEnv("PROGRESS_HMAC_SECRET", SECRET);
    vi.stubEnv("THREADBASE_CONVERSATIONS_DIR", join(tmpBase, "conversations"));
    server = new StreamerServer({
      port: 0,
      apiKey: API_KEY,
      localNoAuth: false,
      verbose: false,
      cacheDir: join(tmpBase, "cache"),
      scanProfiles: [{ id: "test", label: "Test", configDir: tmpBase, enabled: true, emoji: "🧪" }],
    });
    await server.listen(0, { awaitReady: true });
    baseUrl = `http://localhost:${server.port}`;
  });

  afterAll(async () => {
    await server.close();
    vi.unstubAllEnvs();
    rmSync(tmpBase, { recursive: true, force: true });
  });

  it("reports status, conversation and no failure for a session started without a path", async () => {
    const started = await api("/api/sessions/start", { flow: "default" });
    expect(started.status).toBeLessThan(300);
    const id: string = started.body.sessionId ?? started.body.id;

    const broadcast = vi.spyOn((server as any).wsHub, "broadcast");
    const first = await api(`/api/sessions/${id}/input`, { text: "first question" });
    expect(first.status).toBe(202);
    expect(broadcast).toHaveBeenCalledWith({
      type: "session_update",
      session: expect.objectContaining({ id, status: "running", promptCount: 1 }),
    });
    await progress(id, first.body.turnId, {
      type: "agent_output",
      stage: "done",
      payload: { content: "first answer" },
    });

    const done = (await api(`/api/sessions/${id}`)).body;
    expect(done.status).toBe("waiting_input");
    expect(done.promptCount).toBe(1);
    expect(done.multiAgent).toBe(true);
    expect(done).not.toHaveProperty("failureReason");

    const second = await api(`/api/sessions/${id}/input`, { text: "second question" });
    expect((await api(`/api/sessions/${id}`)).body.status).toBe("running");
    // What a client that refetches on the frame would find on disk at that moment.
    let onDiskAtFrame = "";
    broadcast.mockImplementation(function (this: unknown, m: { type: string }) {
      if (m.type === "turn_failure") {
        onDiskAtFrame = readFileSync(join(tmpBase, "conversations", `${id}.jsonl`), "utf8");
      }
    });
    await progress(id, second.body.turnId, {
      type: "terminal_failure",
      payload: { reason: "boom" },
    });
    expect((await api(`/api/sessions/${id}`)).body.status).toBe("waiting_input");
    expect(onDiskAtFrame).toContain('"failed":true');
    broadcast.mockRestore();

    await vi.waitFor(
      async () => expect((await api(`/api/conversations/${id}`)).status).not.toBe(503),
      { timeout: 10_000 },
    );
    const conversation = await api(`/api/conversations/${id}`);
    expect(conversation.status).toBe(200);
    expect(
      conversation.body.messages.map((m: { role: string; text: string }) => [m.role, m.text]),
    ).toEqual([
      ["user", "first question"],
      ["assistant", "first answer"],
      ["user", "second question"],
      ["assistant", "boom"],
    ]);
    expect(conversation.body.messages.map((m: { failed?: boolean }) => m.failed)).toEqual([
      undefined,
      undefined,
      undefined,
      true,
    ]);
    expect(conversation.body.messages[1]).not.toHaveProperty("failed");
    expect(conversation.body.meta).toMatchObject({ id, messageCount: 4, resumable: true });

    const page = await api(`/api/conversations/${id}?msg_limit=2`);
    expect(page.body.messages.map((m: { message_index: number }) => m.message_index)).toEqual([
      2, 3,
    ]);
    expect(page.body.message_pagination).toMatchObject({ total: 4, has_more_older: true });

    const stopped = await api(`/api/sessions/${id}/stop?delete=true`, {});
    expect(stopped.status).toBe(200);
    expect((await api(`/api/conversations/${id}`)).body.messages ?? []).toEqual([]);
  });

  it("serves a transcript written before failed records existed unchanged", async () => {
    const id = "pre_change_transcript";
    writeFileSync(
      join(tmpBase, "conversations", `${id}.jsonl`),
      '{"role":"user","turnId":"t1","content":"old question","timestamp":1000}\n' +
        '{"role":"assistant","turnId":"t1","content":"old answer","timestamp":2000,"reviewerOverruled":true}\n',
    );
    const conversation = await api(`/api/conversations/${id}`);
    expect(conversation.status).toBe(200);
    const row = (uuid: string, index: number, role: string, text: string, at: number) => ({
      uuid,
      message_index: index,
      role,
      timestamp: new Date(at).toISOString(),
      text,
      tool_calls: [],
      has_images: false,
      parent_uuid: null,
      permission_mode: null,
      is_sidechain: false,
      is_tool_result: false,
      attachment: null,
      content: [],
    });
    expect(conversation.body.messages).toEqual([
      row("t1-user", 0, "user", "old question", 1000),
      row("t1-assistant", 1, "assistant", "old answer", 2000),
    ]);
  });
});
