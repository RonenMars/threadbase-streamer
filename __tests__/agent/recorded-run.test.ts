// The recorded build-feature run the types package ships (KTD24), replayed
// through the progress route: every frame a subscribed phone gets carries the
// event's flow and step, and a phone that joins halfway, reads the run route
// and follows the frames ends with the same attempts as one there from the
// start. Only Temporal and node-pty are faked.
import crypto from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProgressEvent } from "@threadbase-sh/agent-types";
import run from "@threadbase-sh/agent-types/fixtures/build-feature-run.json";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";

const events = run as unknown as ProgressEvent[];

// What the worker holds: the attempts and card of the events posted so far.
const posted: ProgressEvent[] = [];
const agent = vi.hoisted(() => ({
  startSession: vi.fn(async (sessionId: string) => `session-${sessionId}`),
  sendUserInput: vi.fn(async () => undefined),
  sendGateAnswer: vi.fn(async () => undefined),
  stopRun: vi.fn(async () => undefined),
  endSession: vi.fn(async () => undefined),
  getSessionStage: vi.fn(async () => "done"),
  getRunState: vi.fn(),
  getAttemptOutput: vi.fn(async () => null),
  readCatalogue: vi.fn(async () => ({
    flows: [{ name: "build-feature", steps: [] }],
    roles: [],
  })),
}));

vi.mock("../../src/agent/agent-client", () => ({ createAgentClient: () => agent }));
vi.mock("../../src/process-discovery", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/process-discovery")>()),
  discoverClaudeProcesses: vi.fn().mockReturnValue([]),
}));
vi.mock("node-pty", () => ({ spawn: vi.fn() }));

import { StreamerServer } from "../../src/server";

const API_KEY = "tb_test_key_recorded_run";
const SECRET = "recorded-run-secret";

type Attempt = string;
const attemptOf = (step: { id: string; attempt: number }): Attempt => `${step.id}#${step.attempt}`;

function runState() {
  const open = posted.filter((e) => e.type === "gate_open").at(-1);
  const closed =
    open &&
    posted.some((e) => e.type === "gate_closed" && e.payload?.gateId === open.payload?.gateId);
  const steps = new Map<string, { id: string; kind: string }>();
  for (const e of posted) if (e.step) steps.set(e.step.id, { id: e.step.id, kind: e.step.kind });
  return {
    flow: events[0].flow,
    steps: [...steps.values()],
    attempts: posted
      .filter((e) => e.type === "stage_transition" && e.step)
      .map((e) => ({ step: e.step!.id, attempt: e.step!.attempt, status: "done" })),
    overruled: [],
    ...(open &&
      !closed && {
        card: {
          step: open.step!.id,
          attempt: open.step!.attempt,
          intent: open.payload?.intent,
          gateId: (open.payload as any).gateId,
          question: (open.payload as any).prompt,
          options: (open.payload as any).options,
        },
      }),
  };
}

describe("the recorded build-feature run", () => {
  let server: StreamerServer;
  let baseUrl: string;
  let tmpBase: string;
  let browseRoot: string;

  const api = async (path: string, body?: object) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method: body ? "POST" : "GET",
      headers: { Authorization: `Bearer ${API_KEY}`, "content-type": "application/json" },
      ...(body && { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: (await res.json()) as any };
  };

  const post = async (event: ProgressEvent) => {
    const timestamp = Math.floor(Date.now() / 1000);
    const raw = JSON.stringify({ ...event, timestamp });
    const res = await fetch(`${baseUrl}/internal/sessions/${event.sessionId}/progress`, {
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
    posted.push(event);
  };

  const subscribe = async (sessionId: string) => {
    const ws = new WebSocket(`ws://localhost:${server.port}/ws?key=${API_KEY}`);
    const frames: any[] = [];
    ws.on("message", (data) => frames.push(JSON.parse(data.toString())));
    await new Promise<void>((r) => ws.on("open", () => r()));
    ws.send(JSON.stringify({ type: "subscribe_session", sessionId }));
    return { ws, frames };
  };

  afterEach(async () => {
    await server.close();
    vi.unstubAllEnvs();
    rmSync(tmpBase, { recursive: true, force: true });
    rmSync(browseRoot, { recursive: true, force: true });
  });

  it("relays every event's flow and step, and a phone that joins halfway ends with the same attempts", async () => {
    tmpBase = mkdtempSync(join(tmpdir(), "threadbase-recorded-run-"));
    browseRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "threadbase-recorded-root-")));
    mkdirSync(join(browseRoot, "app"));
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
      browseRoot,
      scanProfiles: [{ id: "test", label: "Test", configDir: tmpBase, enabled: true, emoji: "🧪" }],
      scannerPersistent: false,
      codexRoots: [],
      cursorRoots: [],
    });
    (server as any).checkSessionStartRateLimit = () => true;
    await server.listen(0);
    baseUrl = `http://localhost:${server.port}`;
    agent.getRunState.mockImplementation(async () => runState());

    const id: string = (await api("/api/sessions/start", { path: "app", flow: "build-feature" }))
      .body.sessionId;
    const turnId: string = (await api(`/api/sessions/${id}/input`, { text: "hello" })).body.turnId;
    const early = await subscribe(id);
    await vi.waitFor(() => expect(early.frames.length).toBeGreaterThan(0));

    const half = events.findIndex((e) => e.type === "gate_open") + 1;
    let late: Awaited<ReturnType<typeof subscribe>> | undefined;
    let joined: Attempt[] = [];
    for (const [i, recorded] of events.entries()) {
      if (i === half) {
        // Joins with the card open: it is replayed, then the run route read.
        late = await subscribe(id);
        await vi.waitFor(() =>
          expect(late!.frames.some((f) => f.type === "permission")).toBe(true),
        );
        const read = await api(`/api/sessions/${id}/run`);
        joined = read.body.run.attempts.map((a: any) =>
          attemptOf({ id: a.step, attempt: a.attempt }),
        );
      }
      const event = { ...recorded, sessionId: id, turnId };
      const mark = early.frames.length;
      await post(event);
      // The frames for this event, whatever their kind, name the event's run
      // and step; the session itself keeps its last step once a run's final
      // events name none.
      await vi.waitFor(() => {
        const fresh = early.frames.slice(mark);
        const own = fresh.filter(
          (f) => !f.session && (f.turnId === turnId || f.type === "permission"),
        );
        const views = fresh.filter((f) => f.session).map((f) => f.session);
        expect(own.length + views.length, `event ${i} (${event.type})`).toBeGreaterThan(0);
        for (const f of own) {
          expect(f.flow).toEqual(event.flow);
          expect(f.step).toEqual(event.step);
        }
        for (const v of views) {
          expect(v.flow).toEqual(event.flow);
          if (event.step) expect(v.step).toEqual(event.step);
        }
      });
    }

    const card = late!.frames.find((f) => f.type === "permission");
    const gate = events[half - 1];
    expect(card.step).toEqual(gate.step);
    expect(card.flow).toEqual(gate.flow);
    // Reading the run route while the card was open kept its note marks.
    const cards = early.frames.filter((f) => f.type === "permission");
    const decision = cards.filter((c) => c.gateId === card.gateId).at(-1);
    expect(cards.at(-1).options.map((o: { label: string }) => o.label)).toEqual(["SQLite", "Stop"]);
    expect(decision.options.map((o: any) => o.acceptsNote ?? false)).toEqual([false, true, false]);

    const fromFrames = (frames: any[]) =>
      frames
        .filter((f) => f.type === "session_update" && f.stage && f.step)
        .map((f) => attemptOf(f.step));
    const fromStart = fromFrames(early.frames);
    await vi.waitFor(() => expect([...joined, ...fromFrames(late!.frames)]).toEqual(fromStart));
    expect(fromStart).toEqual(
      events.filter((e) => e.type === "stage_transition" && e.step).map((e) => attemptOf(e.step!)),
    );
    early.ws.close();
    late!.ws.close();
  });
});
