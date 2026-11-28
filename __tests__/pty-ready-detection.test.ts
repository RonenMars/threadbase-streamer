import { EventEmitter } from "events";
import { spawn as mockSpawn } from "node-pty";
import { PTYManager } from "../src/pty-manager";
import type { ManagedSession } from "../src/types";

vi.mock("node-pty", () => {
  function makeMockProcess() {
    const ee = new EventEmitter();
    return {
      pid: 12345,
      onData: (cb: (data: string) => void) => ee.on("data", cb),
      onExit: (cb: (e: { exitCode: number }) => void) => ee.on("exit", cb),
      write: vi.fn(),
      kill: vi.fn(),
      _emit: ee.emit.bind(ee),
    };
  }
  return { spawn: vi.fn(() => makeMockProcess()) };
});

// Real-world boot chunk from the connector/MCP-status splash variant — does
// NOT contain ╭ anywhere. Captured from a stuck session in production logs.
const MCP_SPLASH_BOOT =
  "\x1b7\x1b[r\x1b8\x1b[?25h\x1b[?25l\x1b[?2004h\x1b[?1004h\x1b[?2031h" +
  "\x1b]0;✳ Claude Code\x07\x1b[38;5;174m ▐\x1b[48;5;16m▛███▜\x1b[49m▌" +
  "\x1b[3C\x1b[39m\x1b[1mClaude\x1b[1CCode\x1b[1C\x1b[22m\x1b[38;5;246mv2.1.138\x1b[39m\r\r\n" +
  '❯\xa0Try "how does docusaurus.config.ts work?"\r\n';

// Real-world boot chunk from the Tips banner variant — contains ╭.
const TIPS_BANNER_BOOT =
  "\x1b[38;5;174m╭───\x1b[1CClaude Code v2.1.138" + "─────────────────────────────────────╮\r\r\n";

async function spawnFresh(mgr: PTYManager, projectPath = "/tmp/test") {
  const session = await mgr.startFresh({
    projectPath,
    projectName: "test",
  });
  // The mock spawn function is shared; grab the most recent process via the
  // private map. We expose it via the session's internal process by reaching
  // through the public API: drive the mock by emitting data and check status.
  return session;
}

async function spawnResume(mgr: PTYManager, sessionId = "uuid-resume") {
  return mgr.start(sessionId, {
    projectPath: "/tmp/test",
    projectName: "test",
    branch: "main",
  });
}

function getMockProc(mgr: PTYManager, sessionId: string): any {
  return (mgr as any).sessions.get(sessionId).process;
}

describe("PTYManager — ready detection", () => {
  it("detects ╭ marker (Tips banner variant)", async () => {
    const statusChanges: ManagedSession[] = [];
    const ready: ManagedSession[] = [];
    const mgr = new PTYManager({
      onStatusChange: (s) => statusChanges.push(s),
      onReady: (s) => ready.push(s),
    });
    const session = await spawnFresh(mgr);
    const proc = getMockProc(mgr, session.id);

    expect(session.provider).toBe("claude-code");
    proc._emit("data", TIPS_BANNER_BOOT);

    expect(statusChanges.some((s) => s.status === "waiting_input")).toBe(true);
    expect(ready).toHaveLength(1);
    mgr.dispose();
  });

  it("detects ❯ marker when ╭ is absent (MCP splash variant)", async () => {
    const statusChanges: ManagedSession[] = [];
    const ready: ManagedSession[] = [];
    const mgr = new PTYManager({
      onStatusChange: (s) => statusChanges.push(s),
      onReady: (s) => ready.push(s),
    });
    const session = await spawnFresh(mgr);
    const proc = getMockProc(mgr, session.id);

    proc._emit("data", MCP_SPLASH_BOOT);

    expect(MCP_SPLASH_BOOT.includes("╭")).toBe(false);
    expect(statusChanges.some((s) => s.status === "waiting_input")).toBe(true);
    expect(ready).toHaveLength(1);
    mgr.dispose();
  });

  it("flushes queued input once ❯ marker fires", async () => {
    vi.useFakeTimers();
    try {
      const mgr = new PTYManager();
      const session = await spawnFresh(mgr);
      const proc = getMockProc(mgr, session.id);

      // User types before Claude is ready — input gets queued.
      const promptCount = mgr.sendInput(session.id, "hi");
      expect(promptCount).toBe(1);
      expect(proc.write).not.toHaveBeenCalled();

      // Claude's TUI shows the MCP splash with ❯ — should flush "hi" now.
      proc._emit("data", MCP_SPLASH_BOOT);

      // Paste body lands first. The trailing \r is deferred via setTimeout so
      // Claude's TUI gets a tick to process the paste before Enter arrives —
      // see buildPasteBytes() comment for the 2026-05-27 stuck-session
      // regression that motivated the split.
      expect(proc.write).toHaveBeenCalledWith("\x1b[200~hi\x1b[201~");
      expect(proc.write).not.toHaveBeenCalledWith("\r");

      vi.advanceTimersByTime(20);
      expect(proc.write).toHaveBeenCalledWith("\r");
      mgr.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("flushes queued input via time-fallback when no marker ever fires", async () => {
    vi.useFakeTimers();
    try {
      const mgr = new PTYManager();
      const session = await spawnFresh(mgr);
      const proc = getMockProc(mgr, session.id);

      mgr.sendInput(session.id, "hello");
      expect(proc.write).not.toHaveBeenCalled();

      // Tick #1: small chunk, no marker, well under the backstop window.
      proc._emit("data", "\x1b[?2004h booting...");
      expect(proc.write).not.toHaveBeenCalled();

      // Advance past the flat backstop. It is a timer, not a chunk check, so
      // it fires here on its own — the queued input is flushed without needing
      // any further output from the PTY.
      vi.advanceTimersByTime(10_500);

      // A later marker-less chunk changes nothing; the session is already out
      // of pendingReady by now.
      proc._emit("data", "still booting...");

      // Paste body first, then \r after the submit delay.
      expect(proc.write).toHaveBeenCalledWith("\x1b[200~hello\x1b[201~");
      vi.advanceTimersByTime(20);
      expect(proc.write).toHaveBeenCalledWith("\r");
      mgr.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("wraps @<path> input in bracketed-paste markers and submits via deferred \\r", async () => {
    // Regression — two-part:
    // 1. (2026-05-20) Input like "@/Users/foo/img.heic describe this" opens
    //    Claude's @-mention picker. A plain \r is captured as "accept
    //    completion" rather than "submit". Bracketed paste bypasses the
    //    picker — see docs/postmortems/2026-05-20-pty-bracketed-paste-fix.md.
    // 2. (2026-05-27, session 39118d3e) The bracketed wrap landed but the
    //    TUI was mid-render of a startup status banner when the bytes
    //    arrived, so the inline \r still didn't submit. We now split the
    //    paste body and the trailing \r across two PTY writes with a tiny
    //    delay, giving the TUI a tick to process the paste before Enter.
    vi.useFakeTimers();
    try {
      const mgr = new PTYManager();
      const session = await spawnFresh(mgr);
      const proc = getMockProc(mgr, session.id);

      // Get the session past pendingReady so direct write (not queue) runs.
      proc._emit("data", MCP_SPLASH_BOOT);
      proc.write.mockClear();

      mgr.sendInput(session.id, "@/Users/foo/img.heic describe this");

      // Immediately after sendInput(), only the paste body has been written.
      // The trailing \r must NOT have landed yet — that's the whole point of
      // the split: Claude's TUI needs an event-loop tick first.
      expect(proc.write).toHaveBeenCalledTimes(1);
      expect(proc.write).toHaveBeenCalledWith(
        "\x1b[200~@/Users/foo/img.heic describe this\x1b[201~",
      );

      // Advance past the submit delay; now \r is written.
      vi.advanceTimersByTime(20);
      expect(proc.write).toHaveBeenCalledTimes(2);
      expect(proc.write).toHaveBeenLastCalledWith("\r");
      mgr.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("defers \\r submit while the TUI keeps repainting (redraw race)", async () => {
    // Regression for 2026-07 session 14dda340: a "Yes" reply landed while
    // Claude's TUI was still mid-redraw right after posting its question. The
    // old fixed SUBMIT_DELAY_MS timer fired \r regardless of TUI activity, so
    // the redraw could absorb the Enter and the reply never became a
    // submitted JSONL turn even though the session kept running. writeSubmit
    // now polls until the PTY has been quiet for a full SUBMIT_DELAY_MS
    // before writing \r.
    vi.useFakeTimers();
    try {
      const mgr = new PTYManager();
      const session = await spawnFresh(mgr);
      const proc = getMockProc(mgr, session.id);

      proc._emit("data", MCP_SPLASH_BOOT);
      proc.write.mockClear();

      mgr.sendInput(session.id, "Yes");
      expect(proc.write).toHaveBeenCalledTimes(1);

      // TUI is still repainting: a chunk lands just before the first poll.
      vi.advanceTimersByTime(10);
      proc._emit("data", "\x1b[2K\x1b[1Grepainting...");

      // The original poll tick (16ms) fires now, but the PTY went quiet only
      // 6ms ago — not yet quiet for SUBMIT_DELAY_MS, so \r must NOT submit.
      vi.advanceTimersByTime(6);
      expect(proc.write).toHaveBeenCalledTimes(1);

      // Once the PTY has been quiet for a full SUBMIT_DELAY_MS, \r submits.
      vi.advanceTimersByTime(16);
      expect(proc.write).toHaveBeenCalledTimes(2);
      expect(proc.write).toHaveBeenLastCalledWith("\r");
      mgr.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("submits \\r after SUBMIT_MAX_WAIT_MS even if the PTY never goes quiet", async () => {
    // Bound on the quiescence wait: a pathologically chatty or wedged PTY
    // must not hold a queued reply forever.
    vi.useFakeTimers();
    try {
      const mgr = new PTYManager();
      const session = await spawnFresh(mgr);
      const proc = getMockProc(mgr, session.id);

      proc._emit("data", MCP_SPLASH_BOOT);
      proc.write.mockClear();

      mgr.sendInput(session.id, "Yes");
      expect(proc.write).toHaveBeenCalledTimes(1);

      // Keep the PTY "busy" with a chunk on every poll tick, well past the
      // SUBMIT_MAX_WAIT_MS cap — \r must still submit rather than wait forever.
      for (let elapsed = 0; elapsed < 600; elapsed += 16) {
        vi.advanceTimersByTime(16);
        proc._emit("data", "still repainting...");
      }
      expect(proc.write).toHaveBeenCalledTimes(2);
      expect(proc.write).toHaveBeenLastCalledWith("\r");
      mgr.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not re-fire markReady on subsequent matching chunks", async () => {
    const ready: ManagedSession[] = [];
    const mgr = new PTYManager({ onReady: (s) => ready.push(s) });
    const session = await spawnFresh(mgr);
    const proc = getMockProc(mgr, session.id);

    proc._emit("data", TIPS_BANNER_BOOT);
    proc._emit("data", TIPS_BANNER_BOOT);
    proc._emit("data", "❯ another prompt arrow somewhere");

    // onReady should only have fired once — pendingReady was cleared after
    // the first match.
    expect(ready).toHaveLength(1);
    mgr.dispose();
  });

  it("flushes queued input via quiet-timeout when the PTY goes silent (no marker, no further chunk)", async () => {
    vi.useFakeTimers();
    try {
      const statusChanges: ManagedSession[] = [];
      const ready: ManagedSession[] = [];
      const mgr = new PTYManager({
        onStatusChange: (s) => statusChanges.push(s),
        onReady: (s) => ready.push(s),
      });
      const session = await spawnFresh(mgr);
      const proc = getMockProc(mgr, session.id);

      mgr.sendInput(session.id, "hello");

      // Chunk with no marker, well under both the quiet-detect window and the
      // 10s fallback. Nothing should fire yet.
      proc._emit("data", "\x1b[?2004h booting...");
      expect(statusChanges.some((s) => s.status === "waiting_input")).toBe(false);

      // No further chunk ever arrives (Claude is blocked on a prompt with no
      // marker in the boot screen). Silence alone must NOT be read as
      // readiness — that is what let input leak into a TUI still replaying a
      // resume (session bb94c668) — so the 500ms quiet window changes nothing.
      vi.advanceTimersByTime(500);

      expect(statusChanges.some((s) => s.status === "waiting_input")).toBe(false);
      expect(ready).toHaveLength(0);
      expect(proc.write).not.toHaveBeenCalled();

      // The flat backstop is what stops this session hanging forever: it fires
      // on a timer, so it works even though no further chunk ever arrives.
      vi.advanceTimersByTime(8_000);

      expect(statusChanges.some((s) => s.status === "waiting_input")).toBe(true);
      expect(ready).toHaveLength(1);

      expect(proc.write).toHaveBeenCalledWith("\x1b[200~hello\x1b[201~");
      vi.advanceTimersByTime(20);
      expect(proc.write).toHaveBeenCalledWith("\r");
      mgr.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  // These two tests deliberately do NOT use fake timers: the new code path
  // (recheckReadyFromScreen) awaits getOutputLines(), whose xterm-headless
  // write callback needs a genuine event-loop tick to settle — the same
  // reason __tests__/pty-shell-prompt-detection.test.ts uses a real `settle`
  // delay instead of vi.useFakeTimers() for screen-read-dependent assertions.

  it("re-derives waiting_input from the rendered screen when a later chunk doesn't carry the marker", async () => {
    // Regression: mid-conversation, Claude's TUI can return to an idle prompt
    // without retransmitting ╭/❯ in the specific chunk that finishes the
    // reply (differential repaint — the box was already drawn earlier and
    // doesn't get redrawn just to update a status line). Before this fix,
    // the quiet-timeout fallback only fired for the FIRST prompt after
    // spawn/resume (gated on pendingReady), so this case went undetected
    // forever — status stayed "running" even though Claude was done and
    // idling for input.
    const statusChanges: ManagedSession[] = [];
    const mgr = new PTYManager({ onStatusChange: (s) => statusChanges.push(s) });
    const session = await spawnFresh(mgr);
    const proc = getMockProc(mgr, session.id);

    // First prompt: boot marker fires, pendingReady clears.
    proc._emit("data", TIPS_BANNER_BOOT);
    expect(statusChanges.some((s) => s.status === "waiting_input")).toBe(true);
    statusChanges.length = 0;

    // User sends a second message — status flips back to "running".
    // pendingReady is NOT re-armed for this turn (only spawn/resume does).
    mgr.sendInput(session.id, "what's next?");

    // Claude replies and finishes, but the final chunk only updates a
    // status line — no ╭ or ❯ in this chunk's raw text. The box from the
    // original TIPS_BANNER_BOOT render is still on screen, just not
    // retransmitted.
    proc._emit("data", "Sautéed for 3s\r\n────────────\r\n> \r\n");
    expect(statusChanges.some((s) => s.status === "waiting_input")).toBe(false);

    // No further chunk ever arrives. Waiting past the quiet-detect window
    // (500ms) plus settle time should re-check the rendered screen (which
    // still contains the original ╭ box) and flip back to waiting_input.
    await new Promise((r) => setTimeout(r, 700));

    expect(statusChanges.some((s) => s.status === "waiting_input")).toBe(true);
    mgr.dispose();
  });

  it("stays running via the screen recheck when no marker is anywhere on screen", async () => {
    // Sanity check for the same code path: if the marker genuinely isn't on
    // screen (Claude is still actually working), the recheck must not
    // false-positive into waiting_input.
    const statusChanges: ManagedSession[] = [];
    const mgr = new PTYManager({ onStatusChange: (s) => statusChanges.push(s) });
    const session = await spawnFresh(mgr);
    const proc = getMockProc(mgr, session.id);

    proc._emit("data", MCP_SPLASH_BOOT);
    statusChanges.length = 0;
    mgr.sendInput(session.id, "keep going");

    // Scroll the boot ❯ marker off the viewport (PTY_ROWS=40) with filler
    // output before the no-marker "still working" chunk, so the recheck
    // window (last 40 rendered lines) genuinely contains no marker.
    proc._emit("data", Array(45).fill("filler line\r\n").join(""));
    proc._emit("data", "still working on it, no prompt markers here...");
    expect(statusChanges.some((s) => s.status === "waiting_input")).toBe(false);

    await new Promise((r) => setTimeout(r, 700));

    expect(statusChanges.some((s) => s.status === "waiting_input")).toBe(false);
    mgr.dispose();
  });

  it("does not fire the quiet-timeout while chunks keep arriving within the debounce window", async () => {
    vi.useFakeTimers();
    try {
      const statusChanges: ManagedSession[] = [];
      const mgr = new PTYManager({ onStatusChange: (s) => statusChanges.push(s) });
      const session = await spawnFresh(mgr);
      const proc = getMockProc(mgr, session.id);

      // Simulate a steady stream of small chunks (no marker), each arriving
      // well inside the 500ms debounce window — mimics Claude mid-response.
      for (let i = 0; i < 5; i++) {
        proc._emit("data", `chunk ${i}...`);
        vi.advanceTimersByTime(200);
      }

      // The debounce should have been re-armed on every chunk, so the quiet
      // handler never got 500ms of uninterrupted silence to fire in.
      expect(statusChanges.some((s) => s.status === "waiting_input")).toBe(false);

      // Going quiet is still not enough on its own — no marker has been
      // painted, so the screen recheck finds nothing and the session stays
      // held. Only the flat backstop releases it.
      vi.advanceTimersByTime(500);
      expect(statusChanges.some((s) => s.status === "waiting_input")).toBe(false);

      vi.advanceTimersByTime(8_000);
      expect(statusChanges.some((s) => s.status === "waiting_input")).toBe(true);
      mgr.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

// Claude keeps its `❯` input box painted for the whole turn, so the marker
// alone flipped a session to waiting_input ~50ms after every submit — and the
// "waiting for your input" push fired as the agent started. OSC 9;4 (terminal
// progress) is Claude's own turn signal: 9;4;3 at turn start, 9;4;0 at turn
// end. Real timers: the turn-end path reads the rendered screen.
// The title-spinner encoding of the same signal (what Claude 2.1.280 emits) is
// replayed from a raw capture in turn-signal-replay.test.ts.
describe("PTYManager — turn end follows OSC 9;4, not the always-painted ❯", () => {
  const PROGRESS_IDLE = "\x1b]9;4;0;\x07";
  const PROGRESS_BUSY = "\x1b]9;4;3;\x07";
  const ECHO_WITH_BOX = "────\r\n❯ what's next?\r\n────\r\n";
  const settle = () => new Promise((r) => setTimeout(r, 700));

  async function bootedWithProgress() {
    const statusChanges: ManagedSession[] = [];
    const mgr = new PTYManager({ onStatusChange: (s) => statusChanges.push(s) });
    const session = await spawnFresh(mgr);
    const proc = getMockProc(mgr, session.id);
    proc._emit("data", PROGRESS_IDLE + MCP_SPLASH_BOOT);
    expect(statusChanges.at(-1)?.status).toBe("waiting_input");
    statusChanges.length = 0;
    return { mgr, session, proc, statusChanges };
  }

  it("stays running while the turn is open, and settles when 9;4;0 arrives", async () => {
    const { mgr, session, proc, statusChanges } = await bootedWithProgress();

    mgr.sendInput(session.id, "what's next?");
    // The echo lands before Claude's 9;4;3 and already carries ❯.
    proc._emit("data", ECHO_WITH_BOX);
    proc._emit("data", PROGRESS_BUSY + ECHO_WITH_BOX);
    await settle();
    expect(statusChanges.map((s) => s.status)).toEqual(["running"]);

    proc._emit("data", `✻ Baked for 3s${PROGRESS_IDLE}`);
    await vi.waitFor(() => expect(statusChanges.at(-1)?.status).toBe("waiting_input"));
    expect(statusChanges.at(-1)?.statusSource).toBe("turn-signal");
    mgr.dispose();
  });

  it("counts a 9;4 escape split across two chunks", async () => {
    const { mgr, session, proc, statusChanges } = await bootedWithProgress();

    mgr.sendInput(session.id, "what's next?");
    proc._emit("data", PROGRESS_BUSY + ECHO_WITH_BOX);
    proc._emit("data", "done\x1b]9;4");
    await settle();
    expect(statusChanges.at(-1)?.status).toBe("running");
    proc._emit("data", ";0;\x07");
    await vi.waitFor(() => expect(statusChanges.at(-1)?.status).toBe("waiting_input"));
    mgr.dispose();
  });

  it("releases a submit that never opens a turn (slash command)", async () => {
    const { mgr, session, proc, statusChanges } = await bootedWithProgress();

    mgr.sendInput(session.id, "/help");
    proc._emit("data", ECHO_WITH_BOX);
    await settle();
    expect(statusChanges.at(-1)?.status).toBe("running");

    await new Promise((r) => setTimeout(r, 3_000));
    await vi.waitFor(() => expect(statusChanges.at(-1)?.status).toBe("waiting_input"));
    mgr.dispose();
  }, 10_000);

  it("keeps marker-only readiness for a CLI that emits no turn signal", async () => {
    const statusChanges: ManagedSession[] = [];
    const mgr = new PTYManager({ onStatusChange: (s) => statusChanges.push(s) });
    const session = await spawnFresh(mgr);
    const proc = getMockProc(mgr, session.id);
    // The captured boot carries the `✳` title, which is itself a turn signal.
    const untitledBoot = MCP_SPLASH_BOOT.replace("\x1b]0;✳ Claude Code\x07", "");
    expect(untitledBoot).not.toBe(MCP_SPLASH_BOOT);
    proc._emit("data", untitledBoot);
    statusChanges.length = 0;

    mgr.sendInput(session.id, "what's next?");
    proc._emit("data", ECHO_WITH_BOX);
    expect(statusChanges.map((s) => s.status)).toEqual(["running", "waiting_input"]);
    mgr.dispose();
  });
});

// Regression for the resume side of the "dot bug": before the fix, start()
// (resume path) did NOT add the session to pendingReady and fired onReady
// synchronously at spawn time. Input written during the JSONL restore window
// would be swallowed by Claude's boot UI — the first user message vanished and
// a second message (often just ".") appeared to trigger both. The contract is
// now symmetric: start() and startFresh() both queue input until the prompt
// marker arrives, then flush.
describe("PTYManager — resume input queueing", () => {
  it("queues input sent during resume boot and flushes at first prompt", async () => {
    vi.useFakeTimers();
    try {
      const ready: ManagedSession[] = [];
      const mgr = new PTYManager({ onReady: (s) => ready.push(s) });
      const session = await spawnResume(mgr);
      const proc = getMockProc(mgr, session.id);

      // onReady must NOT have fired synchronously at spawn — the old behavior
      // broadcast session_ready before Claude was actually ready.
      expect(ready).toHaveLength(0);

      // User taps Send while Claude is still restoring the JSONL.
      const promptCount = mgr.sendInput(session.id, "what's the plan?");
      expect(promptCount).toBe(1);
      expect(proc.write).not.toHaveBeenCalled();

      // Claude finishes booting and renders the prompt.
      proc._emit("data", MCP_SPLASH_BOOT);

      // Queued input flushes via the same split-write contract: paste body
      // first, then \r after the submit delay.
      expect(proc.write).toHaveBeenCalledWith("\x1b[200~what's the plan?\x1b[201~");
      vi.advanceTimersByTime(20);
      expect(proc.write).toHaveBeenCalledWith("\r");
      // onReady fires exactly once, after the marker — not at spawn.
      expect(ready).toHaveLength(1);
      mgr.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("flushes multiple queued resume inputs in arrival order", async () => {
    vi.useFakeTimers();
    try {
      const mgr = new PTYManager();
      const session = await spawnResume(mgr, "uuid-resume-multi");
      const proc = getMockProc(mgr, session.id);

      mgr.sendInput(session.id, "first");
      mgr.sendInput(session.id, "second");
      expect(proc.write).not.toHaveBeenCalled();

      proc._emit("data", TIPS_BANNER_BOOT);

      // First paste lands immediately, its \r is deferred. Second paste is
      // staggered so it lands *after* the first \r — preventing interleaved
      // paste/submit pairs that Claude's TUI would treat ambiguously.
      expect(proc.write).toHaveBeenCalledTimes(1);
      expect(proc.write.mock.calls[0][0]).toBe("\x1b[200~first\x1b[201~");

      // Timeline: 0=paste1, 16ms=\r1, 32ms=paste2, 48ms=\r2.
      vi.advanceTimersByTime(60);

      expect(proc.write).toHaveBeenCalledTimes(4);
      expect(proc.write.mock.calls[0][0]).toBe("\x1b[200~first\x1b[201~");
      expect(proc.write.mock.calls[1][0]).toBe("\r");
      expect(proc.write.mock.calls[2][0]).toBe("\x1b[200~second\x1b[201~");
      expect(proc.write.mock.calls[3][0]).toBe("\r");
      mgr.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("PTYManager — additional directories", () => {
  function spawnArgs(): string[] {
    const calls = (mockSpawn as any).mock.calls;
    return calls[calls.length - 1][1] as string[];
  }

  beforeEach(() => {
    (mockSpawn as any).mockClear();
  });

  it("startFresh passes additionalPaths as one variadic --add-dir group", async () => {
    const mgr = new PTYManager();
    const session = await mgr.startFresh({
      projectPath: "/tmp/test",
      additionalPaths: ["/tmp/a", "/tmp/b"],
    });
    const args = spawnArgs();

    expect(args.filter((a) => a === "--add-dir")).toHaveLength(1);
    expect(args.slice(args.indexOf("--add-dir"), args.indexOf("--add-dir") + 3)).toEqual([
      "--add-dir",
      "/tmp/a",
      "/tmp/b",
    ]);
    expect(session.additionalPaths).toEqual(["/tmp/a", "/tmp/b"]);
    mgr.dispose();
  });

  it("resume merges additionalPaths into the server-wide addDir without repeats", async () => {
    const mgr = new PTYManager();
    await mgr.start("uuid-resume", {
      projectPath: "/tmp/test",
      additionalPaths: ["/tmp/b", "/tmp/c"],
      claudeFlags: { addDir: ["/srv/a", "/tmp/b"] },
    });
    const args = spawnArgs();
    const at = args.indexOf("--add-dir");

    expect(args.filter((a) => a === "--add-dir")).toHaveLength(1);
    expect(args.slice(at, at + 4)).toEqual(["--add-dir", "/srv/a", "/tmp/b", "/tmp/c"]);
    mgr.dispose();
  });

  it("emits no --add-dir and no additionalPaths field when there are none", async () => {
    const mgr = new PTYManager();
    const session = await mgr.startFresh({ projectPath: "/tmp/test", additionalPaths: [] });

    expect(spawnArgs()).not.toContain("--add-dir");
    expect(session).not.toHaveProperty("additionalPaths");
    mgr.dispose();
  });
});

describe("PTYManager — spawn permission flags", () => {
  // bypassPermissions is the DEFAULT, and we never pass
  // --dangerously-skip-permissions: bypass is
  // requested through --permission-mode instead. All six CLI modes are accepted;
  // the bypass ones additionally get skipDangerousModePermissionPrompt in the
  // --settings blob so the blocking boot warning can't strand the PTY.
  // See src/claude-flags.ts and src/pty-manager.ts.
  function spawnArgs(): string[] {
    const calls = (mockSpawn as any).mock.calls;
    return calls[calls.length - 1][1] as string[];
  }

  beforeEach(() => {
    (mockSpawn as any).mockClear();
  });

  it("startFresh spawns with --permission-mode bypassPermissions, not --dangerously-skip-permissions", async () => {
    const mgr = new PTYManager();
    await mgr.startFresh({ projectPath: "/tmp/test", projectName: "test" });
    const args = spawnArgs();

    expect(args).toContain("--permission-mode");
    expect(args[args.indexOf("--permission-mode") + 1]).toBe("bypassPermissions");
    expect(args).toContain("--session-id");
    expect(args).not.toContain("--dangerously-skip-permissions");
    mgr.dispose();
  });

  it("resume (start) spawns with --permission-mode bypassPermissions, not --dangerously-skip-permissions", async () => {
    const mgr = new PTYManager();
    await mgr.start("uuid-resume", {
      projectPath: "/tmp/test",
      projectName: "test",
      branch: "main",
    });
    const args = spawnArgs();

    expect(args).toContain("--permission-mode");
    expect(args[args.indexOf("--permission-mode") + 1]).toBe("bypassPermissions");
    expect(args).not.toContain("--dangerously-skip-permissions");
    mgr.dispose();
  });

  it("startFresh honors an explicit permissionMode override", async () => {
    const mgr = new PTYManager();
    await mgr.startFresh({
      projectPath: "/tmp/test",
      projectName: "test",
      permissionMode: "manual",
    });
    const args = spawnArgs();

    expect(args[args.indexOf("--permission-mode") + 1]).toBe("manual");
    mgr.dispose();
  });

  it("resume (start) honors an explicit permissionMode override", async () => {
    const mgr = new PTYManager();
    await mgr.start("uuid-resume", {
      projectPath: "/tmp/test",
      projectName: "test",
      branch: "main",
      permissionMode: "manual",
    });
    const args = spawnArgs();

    expect(args[args.indexOf("--permission-mode") + 1]).toBe("manual");
    mgr.dispose();
  });

  it("accepts bypassPermissions and suppresses the boot warning via --settings", async () => {
    const mgr = new PTYManager();
    await mgr.startFresh({
      projectPath: "/tmp/test",
      projectName: "test",
      permissionMode: "bypassPermissions",
    });
    const args = spawnArgs();

    expect(args[args.indexOf("--permission-mode") + 1]).toBe("bypassPermissions");
    // Without this key the "Bypass Permissions mode" menu blocks the boot and
    // the session never reaches a prompt.
    const settings = JSON.parse(args[args.indexOf("--settings") + 1]);
    expect(settings.skipDangerousModePermissionPrompt).toBe(true);
    expect(args).not.toContain("--dangerously-skip-permissions");
    mgr.dispose();
  });

  it("leaves the --settings blob unchanged for non-bypass modes", async () => {
    const mgr = new PTYManager();
    await mgr.startFresh({
      projectPath: "/tmp/test",
      projectName: "test",
      permissionMode: "acceptEdits",
    });
    const settings = JSON.parse(spawnArgs()[spawnArgs().indexOf("--settings") + 1]);

    expect(settings.spinnerTipsEnabled).toBe(false);
    expect(settings.skipDangerousModePermissionPrompt).toBeUndefined();
    mgr.dispose();
  });

  it("appends allowlisted claudeFlags and extra args on both spawn paths", async () => {
    const mgr = new PTYManager();
    const flags = { addDir: ["/srv/a"], allowedTools: ["Read"] };

    await mgr.startFresh({
      projectPath: "/tmp/test",
      claudeFlags: flags,
      claudeExtraArgs: "--bare",
    });
    let args = spawnArgs();
    expect(args).toContain("--add-dir");
    expect(args[args.indexOf("--add-dir") + 1]).toBe("/srv/a");
    expect(args[args.indexOf("--allowedTools") + 1]).toBe("Read");
    // Extra args land last so the escape hatch can override the allowlist.
    expect(args[args.length - 1]).toBe("--bare");

    await mgr.start("uuid-flags", {
      projectPath: "/tmp/test",
      claudeFlags: flags,
      claudeExtraArgs: "--bare",
    });
    args = spawnArgs();
    expect(args).toContain("--resume");
    expect(args[args.indexOf("--add-dir") + 1]).toBe("/srv/a");
    expect(args[args.length - 1]).toBe("--bare");
    mgr.dispose();
  });

  // Regression: session bb94c668 (2026-07-31). A resume replaying a 506 KB
  // JSONL went quiet for 668ms mid-boot; the quiet-checker read that silence as
  // readiness, cleared pendingReady, and the next POST /input was written into a
  // TUI that had not started reading stdin. The bytes were not discarded — they
  // sat in the tty buffer and were consumed later, so the user's NEXT message
  // arrived carrying the previous one as a prefix ("HelloHello test 1233").
  describe("boot readiness is never inferred from silence", () => {
    // A resume replaying history: real output, no prompt marker yet.
    const REPLAY_CHUNK = "\x1b[38;5;246m  … +122 lines\x1b[39m\r\n";

    async function quietTick(): Promise<void> {
      // Drive the debounced quiet-checker without waiting real time.
      await vi.advanceTimersByTimeAsync(600);
      await Promise.resolve();
    }

    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("stays pendingReady when the PTY falls quiet without a marker", async () => {
      const ready: ManagedSession[] = [];
      const mgr = new PTYManager({ onReady: (s) => ready.push(s) });
      const session = await spawnResume(mgr);
      getMockProc(mgr, session.id)._emit("data", REPLAY_CHUNK);

      await quietTick();

      // The old behaviour marked ready here, at ~500ms, with no marker on screen.
      expect(ready).toHaveLength(0);
      expect((mgr as any).pendingReady.has(session.id)).toBe(true);
      mgr.dispose();
    });

    it("holds input in the queue across that silence, then flushes on the marker", async () => {
      const mgr = new PTYManager({});
      const session = await spawnResume(mgr);
      const proc = getMockProc(mgr, session.id);
      proc._emit("data", REPLAY_CHUNK);
      await quietTick();

      mgr.sendInput(session.id, "Hello");
      // Held, not written — this is the byte that used to leak into the tty.
      expect((mgr as any).queuedInputs.get(session.id)).toEqual(["Hello"]);
      expect(proc.write).not.toHaveBeenCalled();

      proc._emit("data", MCP_SPLASH_BOOT);
      await vi.advanceTimersByTimeAsync(600);

      expect((mgr as any).pendingReady.has(session.id)).toBe(false);
      expect(proc.write).toHaveBeenCalled();
      mgr.dispose();
    });

    it("still releases a boot that never paints a marker, via the flat backstop", async () => {
      const ready: ManagedSession[] = [];
      const mgr = new PTYManager({ onReady: (s) => ready.push(s) });
      const session = await spawnResume(mgr);
      // One chunk, then permanent silence: the old chunk-gated 10s fallback
      // could never fire here, because it only ran when a chunk arrived.
      getMockProc(mgr, session.id)._emit("data", REPLAY_CHUNK);

      await vi.advanceTimersByTimeAsync(8_100);

      expect(ready).toHaveLength(1);
      expect((mgr as any).pendingReady.has(session.id)).toBe(false);
      mgr.dispose();
    });
  });
});
