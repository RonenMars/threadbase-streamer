// P2.2 — external (non-PTY) live tails.
//
// A JSONL written by an external agent (a terminal `claude`, another streamer)
// gets its own tail so mobile is PUSHED transcript lines for it. The push reuses
// the exact shapes mobile already consumes (conversation_events + the legacy
// per-line conversation_event), keyed by the conversation UUID — and must never
// emit any PTY-only event (terminal_output / terminal_replay / session_ready /
// session_update) or a question card for it.

import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import WebSocket from "ws";
// Static, not `await import()` in beforeEach: under load the cold load of the
// server graph took 20-42 s, which by itself blew the 30 s hook timeout.
import { StreamerServer } from "../src/server";

const API_KEY = "tb_test_external_tails";

// A user message line as Claude writes it into the project JSONL.
function userLine(convId: string, text: string, projectPath: string, ts: string): string {
  return `${JSON.stringify({
    sessionId: convId,
    type: "user",
    uuid: `u-${text}`,
    cwd: projectPath,
    timestamp: ts,
    message: { role: "user", content: [{ type: "text", text }] },
  })}\n`;
}

// A line as Claude writes it into a fork's own transcript. Every line carries
// the PARENT's sessionId and isSidechain:true — which is exactly why the tail
// must be keyed off the file, not the line.
function sidechainLine(
  parentId: string,
  agentId: string,
  text: string,
  projectPath: string,
  ts: string,
): string {
  return `${JSON.stringify({
    sessionId: parentId,
    isSidechain: true,
    agentId,
    type: "user",
    uuid: `s-${text}`,
    cwd: projectPath,
    timestamp: ts,
    message: { role: "user", content: [{ type: "text", text }] },
  })}\n`;
}

async function waitFor(pred: () => boolean, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return pred();
}

describe("external live tails", () => {
  let server: StreamerServer;
  let port: number;
  let baseUrl: string;
  let configDir: string;
  let cacheDir: string;
  let projectPath: string;
  let projectDir: string;
  let ws: WebSocket;
  let events: any[];

  beforeEach(async () => {
    configDir = mkdtempSync(join(tmpdir(), "tb-ext-tail-cfg-"));
    cacheDir = mkdtempSync(join(tmpdir(), "tb-ext-tail-cache-"));
    projectPath = mkdtempSync(join(tmpdir(), "tb-ext-tail-proj-"));
    // The project dir must exist before listen(): watchDirectory() is wired at
    // startup against the profile's projects/ root.
    projectDir = join(configDir, "projects", projectPath.replace(/[/\\:.]/g, "-"));
    mkdirSync(projectDir, { recursive: true });

    server = new StreamerServer({
      port: 0,
      apiKey: API_KEY,
      localNoAuth: false,
      verbose: false,
      disableDb: true,
      cacheDir,
      scanProfiles: [{ id: "test", label: "test", configDir, enabled: true, emoji: "🧪" }],
      scannerPersistent: false,
      codexRoots: [],
    });
    await server.listen(0, { awaitReady: true });
    port = server.port;
    baseUrl = `http://localhost:${port}`;

    events = [];
    ws = new WebSocket(`ws://localhost:${port}/ws?key=${API_KEY}`);
    ws.on("message", (d) => {
      try {
        events.push(JSON.parse(d.toString()));
      } catch {
        /* ignore non-JSON */
      }
    });
    await new Promise<void>((r) => ws.on("open", () => r()));
    // A file created before the directory watcher is live never produces an
    // "add". Two things must be true, and neither implies the other:
    // chokidar's initial walk has finished (with ignoreInitial:true, a file the
    // walk sees is swallowed), and the OS watch is actually delivering. On
    // macOS, fs.watch on a directory arms its FSEvents stream asynchronously,
    // and a write before then is lost for good. So wait for chokidar's ready,
    // then write a probe until the watcher reports it.
    const watcher = (server as any).fileWatcher;
    await watcher.whenReady();
    const probe = join(projectDir, "watch-probe.txt");
    let armed = false;
    const onRaw = (_event: string, path: string) => {
      if (String(path).endsWith("watch-probe.txt")) armed = true;
    };
    const dirWatcher = watcher.directories.get(join(configDir, "projects"));
    if (typeof dirWatcher.on !== "function") {
      // darwin: a recursive fs.watch has no chokidar `raw` event to probe, and
      // it reports only .jsonl, so give its FSEvents stream time to start.
      await new Promise((r) => setTimeout(r, 1000));
      return;
    }
    dirWatcher.on("raw", onRaw);
    for (let i = 0; !armed && i < 100; i++) {
      writeFileSync(probe, String(i));
      await new Promise((r) => setTimeout(r, 100));
    }
    dirWatcher.off("raw", onRaw);
    expect(armed).toBe(true);
  });

  afterEach(async () => {
    ws.close();
    await server.close();
    rmSync(configDir, { recursive: true, force: true });
    rmSync(cacheDir, { recursive: true, force: true });
    rmSync(projectPath, { recursive: true, force: true });
  });

  // Transcript frames are scoped to subscribers (#887), so a client must
  // subscribe to the id first and the server must have registered it.
  async function subscribe(id: string): Promise<void> {
    ws.send(JSON.stringify({ type: "subscribe_session", sessionId: id }));
    expect(await waitFor(() => (server as any).sessionSubscribers.has(id))).toBe(true);
  }

  function externalTails(): Map<string, { conversationId: string; lastActivityAt: number }> {
    return (server as any).externalTails;
  }

  it("pushes conversation_events keyed by the conversation UUID for an external append", async () => {
    const convId = "aaaa1111-0000-0000-0000-00000000e001";
    const filePath = join(projectDir, `${convId}.jsonl`);

    // Creating the file is what makes the directory watcher notice it; the tail
    // attaches at EOF, so it's the NEXT append that streams.
    await subscribe(convId);
    writeFileSync(filePath, userLine(convId, "first", projectPath, "2026-07-21T10:00:00.000Z"));
    expect(await waitFor(() => externalTails().size === 1)).toBe(true);

    appendFileSync(filePath, userLine(convId, "second", projectPath, "2026-07-21T10:00:01.000Z"));

    expect(
      await waitFor(() =>
        events.some((e) => e.type === "conversation_events" && e.sessionId === convId),
      ),
    ).toBe(true);

    const batched = events.find((e) => e.type === "conversation_events");
    expect(batched.sessionId).toBe(convId);
    expect(batched.lines.join("")).toContain("second");
    // Legacy per-line shape still ships for older clients.
    expect(events.some((e) => e.type === "conversation_event" && e.sessionId === convId)).toBe(
      true,
    );

    // No PTY-only event may ever be emitted for an external session — a
    // session_update keyed by a conversation UUID would mint a phantom session
    // row in the mobile cache.
    for (const type of [
      "terminal_output",
      "terminal_replay",
      "session_ready",
      "session_update",
      "question",
    ]) {
      expect(events.some((e) => e.type === type)).toBe(false);
    }
  });

  it("emits conversation_updated with ownership=external and refreshes the list row without ?refresh=1", async () => {
    const convId = "aaaa1111-0000-0000-0000-00000000e002";
    const filePath = join(projectDir, `${convId}.jsonl`);

    writeFileSync(filePath, userLine(convId, "first", projectPath, "2026-07-21T11:00:00.000Z"));
    expect(await waitFor(() => externalTails().size === 1)).toBe(true);

    appendFileSync(filePath, userLine(convId, "second", projectPath, "2026-07-21T11:00:05.000Z"));

    expect(
      await waitFor(() =>
        events.some((e) => e.type === "conversation_updated" && e.conversationId === convId),
      ),
    ).toBe(true);

    const updated = events.find((e) => e.type === "conversation_updated");
    expect(updated.ownership).toBe("external");
    expect(updated.messageCount).toBeGreaterThanOrEqual(1);
    expect(updated.lastActivity).toBe("2026-07-21T11:00:05.000Z");

    // The list row is served fresh from the cache the tail just wrote — no
    // ?refresh=1 needed.
    const res = await fetch(`${baseUrl}/api/conversations?limit=50&offset=0`, {
      headers: { Authorization: `Bearer ${API_KEY}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { conversations: Array<{ id: string }> };
    expect(body.conversations.some((c) => c.id === convId)).toBe(true);
  });

  it("never derives a question card from an external tail (no PTY can answer it)", async () => {
    const convId = "aaaa1111-0000-0000-0000-00000000e003";
    const filePath = join(projectDir, `${convId}.jsonl`);
    const questionLine = `${JSON.stringify({
      sessionId: convId,
      type: "assistant",
      uuid: "q-1",
      cwd: projectPath,
      timestamp: "2026-07-21T12:00:01.000Z",
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "toolu_external",
            name: "AskUserQuestion",
            input: {
              questions: [
                {
                  question: "Deploy to prod?",
                  header: "H",
                  options: [{ label: "yes", description: "" }],
                },
              ],
            },
          },
        ],
      },
    })}\n`;

    await subscribe(convId);
    writeFileSync(filePath, userLine(convId, "first", projectPath, "2026-07-21T12:00:00.000Z"));
    expect(await waitFor(() => externalTails().size === 1)).toBe(true);

    appendFileSync(filePath, questionLine);
    expect(
      await waitFor(() =>
        events.some((e) => e.type === "conversation_events" && e.sessionId === convId),
      ),
    ).toBe(true);

    expect(events.some((e) => e.type === "question")).toBe(false);
    expect((server as any).pendingQuestions.size).toBe(0);
  });

  it("does not attach an external tail for a file a managed session already owns", async () => {
    const convId = "aaaa1111-0000-0000-0000-00000000e004";
    const filePath = join(projectDir, `${convId}.jsonl`);
    writeFileSync(filePath, userLine(convId, "first", projectPath, "2026-07-21T13:00:00.000Z"));
    (server as any).sessionFileMap.set("managed-session", filePath);

    (server as any).externalTailManager.maybeAttachExternalTail(filePath);

    expect(externalTails().size).toBe(0);
  });

  it("does not attach an external tail for a JSONL that has not been touched recently", async () => {
    const { utimesSync } = await import("fs");
    const convId = "aaaa1111-0000-0000-0000-00000000e005";
    const filePath = join(projectDir, `${convId}.jsonl`);
    writeFileSync(filePath, userLine(convId, "old", projectPath, "2026-07-21T14:00:00.000Z"));
    const stale = new Date(Date.now() - 10 * 60_000);
    utimesSync(filePath, stale, stale);

    (server as any).externalTailManager.maybeAttachExternalTail(filePath);

    expect(externalTails().size).toBe(0);
  });

  it("caps concurrent external tails and evicts the least recently active", async () => {
    const { EXTERNAL_TAIL_MAX } = await import("../src/server");
    const unwatch = vi.spyOn((server as any).fileWatcher, "unwatch").mockImplementation(() => {});

    const tails = externalTails();
    const now = Date.now();
    for (let i = 0; i < EXTERNAL_TAIL_MAX; i++) {
      tails.set(`/tmp/ext-${i}.jsonl`, {
        conversationId: `ext-${i}`,
        // ext-7 is the least recently active.
        lastActivityAt: i === 7 ? now - 60_000 : now - i,
      });
    }
    expect(tails.size).toBe(EXTERNAL_TAIL_MAX);

    (server as any).externalTailManager.evictExternalTailsIfNeeded();

    expect(tails.size).toBe(EXTERNAL_TAIL_MAX - 1);
    expect(tails.has("/tmp/ext-7.jsonl")).toBe(false);
    expect(unwatch).toHaveBeenCalledWith("/tmp/ext-7.jsonl");
    unwatch.mockRestore();
  });

  it("detaches an external tail after the idle window", async () => {
    const { EXTERNAL_TAIL_IDLE_MS } = await import("../src/server");
    const unwatch = vi.spyOn((server as any).fileWatcher, "unwatch").mockImplementation(() => {});

    const tails = externalTails();
    const now = Date.now();
    tails.set("/tmp/idle.jsonl", {
      conversationId: "idle",
      lastActivityAt: now - EXTERNAL_TAIL_IDLE_MS - 1,
    });
    tails.set("/tmp/busy.jsonl", { conversationId: "busy", lastActivityAt: now });

    (server as any).externalTailManager.sweepIdleExternalTails(now);

    expect(tails.has("/tmp/idle.jsonl")).toBe(false);
    expect(tails.has("/tmp/busy.jsonl")).toBe(true);
    expect(unwatch).toHaveBeenCalledWith("/tmp/idle.jsonl");
    unwatch.mockRestore();
  });

  it("detaches an external tail when its JSONL is deleted", async () => {
    const convId = "aaaa1111-0000-0000-0000-00000000e006";
    const filePath = join(projectDir, `${convId}.jsonl`);
    writeFileSync(filePath, userLine(convId, "first", projectPath, "2026-07-21T15:00:00.000Z"));
    expect(await waitFor(() => externalTails().size === 1)).toBe(true);

    rmSync(filePath, { force: true });

    expect(await waitFor(() => externalTails().size === 0)).toBe(true);
  });

  it("detaches via handleJsonlDeleted when the per-file unlink is dropped", async () => {
    // #393: directory-watcher / shared unlink path must detach even when the
    // per-file watcher's unlink never arrives.
    const convId = "aaaa1111-0000-0000-0000-00000000e007";
    const filePath = join(projectDir, `${convId}.jsonl`);
    writeFileSync(filePath, userLine(convId, "first", projectPath, "2026-07-21T16:00:00.000Z"));
    expect(await waitFor(() => externalTails().size === 1)).toBe(true);

    rmSync(filePath, { force: true });
    (server as any).externalTailManager.handleJsonlDeleted(filePath);

    expect(externalTails().size).toBe(0);
  });

  it("pushes the sub-agent count after a single write without a list request", async () => {
    const parentId = "aaaa1111-0000-0000-0000-00000000e009";
    const agentId = "aquiet0000000001";
    const dir = join(projectDir, parentId, "subagents");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, `agent-${agentId}.jsonl`),
      sidechainLine(parentId, agentId, "first", projectPath, new Date().toISOString()),
    );

    const frame = () =>
      events.find((e) => e.type === "subagents_changed" && e.parentId === parentId);
    await waitFor(() => Boolean(frame()));
    expect(frame()).toMatchObject({ total: 1, active: 1 });
  });

  it("never pushes a subagent transcript, which every HTTP surface hides", async () => {
    // Claude writes a fork's transcript to <project>/<parentId>/subagents/
    // agent-<id>.jsonl. chokidar watches project dirs recursively, so that file
    // looks exactly like a JSONL an external agent is writing — and its first
    // user line is the fork boilerplate the parent conversation never contains.
    // With subagentSessions off, the list, /api/sessions, the detail and
    // subscribe_session all refuse it; this path must too.
    const parentId = "aaaa1111-0000-0000-0000-00000000e008";
    const agentId = "agent-atestfork00000001";
    const subagentDir = join(projectDir, parentId, "subagents");
    mkdirSync(subagentDir, { recursive: true });
    const parentPath = join(projectDir, `${parentId}.jsonl`);
    const subagentPath = join(subagentDir, `${agentId}.jsonl`);

    // Subscribed to both before either file exists, so the "never" below can't
    // pass merely because the fork's frames had no recipient.
    await subscribe(parentId);
    await subscribe(agentId);
    // Positive control: the parent streams over the very same mechanism, so a
    // silent watcher can't pass this test by pushing nothing at all.
    writeFileSync(
      parentPath,
      userLine(parentId, "parent-first", projectPath, "2026-07-21T17:00:00.000Z"),
    );
    writeFileSync(
      subagentPath,
      sidechainLine(parentId, agentId, "fork-first", projectPath, "2026-07-21T17:00:01.000Z"),
    );
    expect(await waitFor(() => externalTails().size === 2)).toBe(true);

    appendFileSync(
      parentPath,
      userLine(parentId, "parent-second", projectPath, "2026-07-21T17:00:02.000Z"),
    );
    appendFileSync(
      subagentPath,
      sidechainLine(
        parentId,
        agentId,
        "FORK-BOILERPLATE-MARKER",
        projectPath,
        "2026-07-21T17:00:03.000Z",
      ),
    );

    expect(
      await waitFor(() =>
        events.some(
          (e) =>
            e.type === "conversation_events" && String(e.lines.join("")).includes("parent-second"),
        ),
      ),
    ).toBe(true);

    // The fork's line was appended first-to-last alongside one that did arrive,
    // so "not yet" cannot be mistaken for "never".
    const pushed = JSON.stringify(events);
    expect(pushed).not.toContain("FORK-BOILERPLATE-MARKER");
    expect(events.some((e) => e.type === "conversation_events" && e.sessionId === agentId)).toBe(
      false,
    );
    expect(events.some((e) => e.type === "conversation_event" && e.sessionId === agentId)).toBe(
      false,
    );
    expect(
      events.some((e) => e.type === "conversation_updated" && e.conversationId === agentId),
    ).toBe(false);
  });
});
