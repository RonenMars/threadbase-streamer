// What the worker is told of the conversation so far, through a real server:
// the transcripts are written and read on disk, and only the Temporal client is faked.
import crypto from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UserInputSignal } from "@threadbase-sh/agent-types";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const sent = vi.hoisted(() => ({ signals: [] as unknown[] }));
vi.mock("../../src/agent/agent-client", () => ({
  createAgentClient: () => ({
    startSession: async (_id: string, opts: { firstInput?: unknown }) => {
      if (opts.firstInput) sent.signals.push(opts.firstInput);
    },
    sendUserInput: async (_id: string, signal: unknown) => void sent.signals.push(signal),
    endSession: async () => undefined,
    getSessionStage: async () => "done",
    readCatalogue: async () => ({
      flows: ["flow-a", "flow-b", "flow-c"].map((name) => ({ name, steps: [] })),
      roles: [],
    }),
  }),
}));
vi.mock("../../src/process-discovery", () => ({
  discoverClaudeProcesses: vi.fn().mockReturnValue([]),
}));

import { StreamerServer } from "../../src/server";

const API_KEY = "tb_test_key_agent_history";
const SECRET = "history-secret";

describe("the history sent with a multi-agent turn", () => {
  let server: StreamerServer;
  let baseUrl: string;
  let tmpBase: string;

  const post = async (path: string, body: object) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(res.status).toBeLessThan(300);
    return (await res.json()) as { sessionId: string; conversationId: string; turnId: string };
  };

  const get = async (path: string) => {
    const res = await fetch(`${baseUrl}${path}`, {
      headers: { Authorization: `Bearer ${API_KEY}` },
    });
    return { status: res.status, body: (await res.json()) as any };
  };

  let seq = 0;
  const end = async (sessionId: string, turnId: string, fields: object) => {
    const timestamp = Math.floor(Date.now() / 1000);
    const event = { sessionId, turnId, eventId: `evt_${++seq}`, seq, timestamp, ...fields };
    const raw = JSON.stringify(event);
    const signature = crypto
      .createHmac("sha256", SECRET)
      .update(`${timestamp}.${raw}`)
      .digest("hex");
    const res = await fetch(`${baseUrl}/internal/sessions/${sessionId}/progress`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-timestamp": String(timestamp),
        "x-progress-signature": signature,
      },
      body: raw,
    });
    expect(res.status).toBe(200);
  };

  /** Starts a session with a first message and answers it. */
  const start = async (message: string, answer: string, conversationId?: string) => {
    const { sessionId, turnId } = await post("/api/sessions/start", {
      flow: "default",
      message,
      ...(conversationId && { conversationId }),
    });
    const history = lastHistory();
    await end(sessionId, turnId, {
      type: "agent_output",
      stage: "done",
      payload: { content: answer },
    });
    return { sessionId, history };
  };

  const lastHistory = () =>
    (sent.signals.at(-1) as UserInputSignal).conversationHistory.map((t) => [t.role, t.content]);

  beforeAll(async () => {
    tmpBase = mkdtempSync(join(tmpdir(), "threadbase-agent-history-"));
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
    (server as any).checkSessionStartRateLimit = () => true;
    await server.listen(0, { awaitReady: true });
    baseUrl = `http://localhost:${server.port}`;
  });

  afterAll(async () => {
    await server.close();
    vi.unstubAllEnvs();
    rmSync(tmpBase, { recursive: true, force: true });
  });

  it("holds the session's earlier turns, a failed one included, and not the new prompt", async () => {
    const { sessionId, history } = await start("q1", "a1");
    expect(history).toEqual([]);

    const second = await post(`/api/sessions/${sessionId}/input`, { text: "q2" });
    expect(lastHistory()).toEqual([
      ["user", "q1"],
      ["assistant", "a1"],
    ]);

    await end(sessionId, second.turnId, { type: "terminal_failure", payload: { reason: "boom" } });
    await post(`/api/sessions/${sessionId}/input`, { text: "q3" });
    expect(lastHistory()).toEqual([
      ["user", "q1"],
      ["assistant", "a1"],
      ["user", "q2"],
      ["assistant", "boom"],
    ]);
  });

  it("keeps the turns from before Resume, and those since, through a second Resume", async () => {
    const before = [
      ["user", "old question"],
      ["assistant", "old answer"],
    ];
    const since = [
      ["user", "resumed question"],
      ["assistant", "resumed answer"],
    ];
    const first = await start("old question", "old answer");
    const resumed = await start("resumed question", "resumed answer", first.sessionId);
    expect(resumed.history).toEqual(before);

    await post(`/api/sessions/${resumed.sessionId}/input`, { text: "next" });
    expect(lastHistory()).toEqual([...before, ...since]);

    const again = await start("third", "third answer", resumed.sessionId);
    expect(again.history).toEqual([...before, ...since, ["user", "next"]]);

    await post(`/api/sessions/${again.sessionId}/input`, { text: "fourth" });
    expect(lastHistory()).toEqual([
      ...before,
      ...since,
      ["user", "next"],
      ["user", "third"],
      ["assistant", "third answer"],
    ]);
  });

  it("carries on from the latest session when an older one is resumed again", async () => {
    const first = await start("first question", "first answer");
    await start("second question", "second answer", first.sessionId);

    const third = await start("third question", "third answer", first.sessionId);
    const upToSecond = [
      ["user", "first question"],
      ["assistant", "first answer"],
      ["user", "second question"],
      ["assistant", "second answer"],
    ];
    expect(third.history).toEqual(upToSecond);

    const fourth = await start("fourth question", "fourth answer", first.sessionId);
    expect(fourth.history).toEqual([
      ...upToSecond,
      ["user", "third question"],
      ["assistant", "third answer"],
    ]);
  });

  it("skips a deleted latest session when the original conversation is resumed", async () => {
    const startFlow = async (
      flow: string,
      message: string,
      answer: string,
      conversationId?: string,
    ) => {
      const started = await post("/api/sessions/start", {
        flow,
        message,
        ...(conversationId && { conversationId }),
      });
      const history = lastHistory();
      await end(started.sessionId, started.turnId, {
        type: "agent_output",
        stage: "done",
        payload: { content: answer },
      });
      return { ...started, history };
    };

    const first = await startFlow("flow-a", "first question", "first answer");
    const second = await startFlow("flow-b", "second question", "second answer", first.sessionId);
    const third = await startFlow("flow-c", "third question", "third answer", first.sessionId);

    const deleted = await fetch(`${baseUrl}/api/sessions/${third.sessionId}/stop?delete=true`, {
      method: "POST",
      headers: { Authorization: `Bearer ${API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(deleted.status).toBe(200);

    const original = await get(`/api/conversations/${first.sessionId}`);
    expect(original.status).toBe(200);
    expect(original.body.meta.flow).toMatchObject({ name: "flow-b" });

    const resumed = await startFlow(
      "flow-a",
      "after delete",
      "after delete answer",
      first.sessionId,
    );
    expect(resumed.conversationId).toBe(second.sessionId);
    expect(resumed.history).toEqual([
      ["user", "first question"],
      ["assistant", "first answer"],
      ["user", "second question"],
      ["assistant", "second answer"],
    ]);

    const surviving = await get(`/api/conversations/${resumed.conversationId}`);
    expect(surviving.status).toBe(200);
    expect(
      surviving.body.messages.map((m: { role: string; text: string }) => [m.role, m.text]),
    ).toEqual([
      ["user", "second question"],
      ["assistant", "second answer"],
    ]);
  });

  it("still carries on from a latest session that was ended without delete", async () => {
    const first = await start("first question", "first answer");
    const second = await start("second question", "second answer", first.sessionId);
    const stopped = await fetch(`${baseUrl}/api/sessions/${second.sessionId}/stop`, {
      method: "POST",
      headers: { Authorization: `Bearer ${API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(stopped.status).toBe(200);

    const resumed = await post("/api/sessions/start", {
      flow: "default",
      message: "after stop",
      conversationId: first.sessionId,
    });
    expect(resumed.conversationId).toBe(second.sessionId);
    expect(lastHistory()).toEqual([
      ["user", "first question"],
      ["assistant", "first answer"],
      ["user", "second question"],
      ["assistant", "second answer"],
    ]);
  });

  it("still 404s a resume of a deleted conversation, and of the deleted latest session by its own id", async () => {
    const first = await start("first question", "first answer");
    const latest = await start("second question", "second answer", first.sessionId);

    const deleteLatest = await fetch(
      `${baseUrl}/api/sessions/${latest.sessionId}/stop?delete=true`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${API_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({}),
      },
    );
    expect(deleteLatest.status).toBe(200);
    const resumeDeletedLatest = await fetch(`${baseUrl}/api/sessions/start`, {
      method: "POST",
      headers: { Authorization: `Bearer ${API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ flow: "default", conversationId: latest.sessionId }),
    });
    expect(resumeDeletedLatest.status).toBe(404);

    const deleteOriginal = await fetch(
      `${baseUrl}/api/sessions/${first.sessionId}/stop?delete=true`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${API_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({}),
      },
    );
    expect(deleteOriginal.status).toBe(200);
    const resumeDeletedOriginal = await fetch(`${baseUrl}/api/sessions/start`, {
      method: "POST",
      headers: { Authorization: `Bearer ${API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ flow: "default", conversationId: first.sessionId }),
    });
    expect(resumeDeletedOriginal.status).toBe(404);
  });
});
