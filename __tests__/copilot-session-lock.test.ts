import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { resolveSessionIds, type SessionIdResolvers } from "../src/process-discovery";
import { copilotSessionForPid } from "../src/services/sessions/copilotSessionLock";
import type { DiscoveredProcess } from "../src/types";

const SESSION = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";
const PID = 4242;
const STARTED = new Date("2026-01-01T12:00:00Z");

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "copilot-lock-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** The layout Copilot CLI 1.0.124 writes: `<id>/inuse.<pid>.lock` holding `<pid>\n`. */
function lock(
  id: string,
  { pid = PID, content = `${pid}\n`, writtenAt = new Date(STARTED.getTime() + 5_000) } = {},
  base = root,
): void {
  mkdirSync(join(base, id), { recursive: true });
  const file = join(base, id, `inuse.${pid}.lock`);
  writeFileSync(file, content);
  utimesSync(file, writtenAt, writtenAt);
}

describe("copilotSessionForPid", () => {
  it("names the session whose lock the live pid wrote", async () => {
    mkdirSync(join(root, OTHER));
    lock(SESSION);

    expect(await copilotSessionForPid(PID, STARTED, root)).toBe(SESSION);
  });

  it("ignores the lock a killed process left behind", async () => {
    lock(SESSION, { pid: PID + 1 });

    expect(await copilotSessionForPid(PID, STARTED, root)).toBeNull();
  });

  it("rejects a lock older than the process now holding the pid", async () => {
    lock(SESSION, { writtenAt: new Date(STARTED.getTime() - 3_600_000) });

    expect(await copilotSessionForPid(PID, STARTED, root)).toBeNull();
  });

  it("is not made ambiguous by a stale lock on a reused pid", async () => {
    lock(OTHER, { writtenAt: new Date(STARTED.getTime() - 3_600_000) });
    lock(SESSION);

    expect(await copilotSessionForPid(PID, STARTED, root)).toBe(SESSION);
  });

  it("answers null when the process start time is unknown", async () => {
    lock(SESSION);

    expect(await copilotSessionForPid(PID, undefined, root)).toBeNull();
  });

  it("answers null when one pid holds two sessions", async () => {
    lock(SESSION);
    lock(OTHER);

    expect(await copilotSessionForPid(PID, STARTED, root)).toBeNull();
  });

  it.each([
    ["empty", ""],
    ["garbage", "{not a pid"],
    ["another pid", `${PID + 1}\n`],
  ])("ignores a lock whose content is %s", async (_name, content) => {
    lock(SESSION, { content });

    expect(await copilotSessionForPid(PID, STARTED, root)).toBeNull();
  });

  it("ignores a directory that is not a session id", async () => {
    lock("backup");

    expect(await copilotSessionForPid(PID, STARTED, root)).toBeNull();
  });

  it("answers null without throwing when the directory is missing", async () => {
    expect(await copilotSessionForPid(PID, STARTED, join(root, "missing"))).toBeNull();
  });

  it("looks under COPILOT_HOME by default", async () => {
    lock(SESSION, {}, join(root, "session-state"));
    vi.stubEnv("COPILOT_HOME", root);
    try {
      expect(await copilotSessionForPid(PID, STARTED)).toBe(SESSION);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("resolveSessionIds for an external Copilot process", () => {
  const proc = (over: Partial<DiscoveredProcess> = {}): DiscoveredProcess => ({
    pid: PID,
    provider: "copilot",
    projectPath: "/tmp/project",
    projectName: "project",
    branch: "",
    conversationId: null,
    startedAt: STARTED,
    ...over,
  });

  // The real reader over the temp root; the other providers must not be asked.
  const resolvers = {
    copilot: (pid: number, startedAt?: Date) => copilotSessionForPid(pid, startedAt, root),
  } as SessionIdResolvers;

  it("fills in the id from the lock, using the OS start time", async () => {
    lock(SESSION);

    const [out] = await resolveSessionIds([proc()], new Map([[PID, STARTED]]), resolvers);

    expect(out.conversationId).toBe(SESSION);
  });

  it("does not trust a lock against the stand-in start time of an unreadable process", async () => {
    lock(SESSION);

    const [out] = await resolveSessionIds([proc()], new Map(), resolvers);

    expect(out.conversationId).toBeNull();
  });

  it("is wired into discovery's default lookups", async () => {
    lock(SESSION, {}, join(root, "session-state"));
    vi.stubEnv("COPILOT_HOME", root);
    try {
      const [out] = await resolveSessionIds([proc()], new Map([[PID, STARTED]]));
      expect(out.conversationId).toBe(SESSION);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps the id argv stated", async () => {
    lock(SESSION);

    const [out] = await resolveSessionIds(
      [proc({ conversationId: OTHER })],
      new Map([[PID, STARTED]]),
      resolvers,
    );

    expect(out.conversationId).toBe(OTHER);
  });

  it("leaves the process as it was when there is no record", async () => {
    const before = proc();

    const [out] = await resolveSessionIds([before], new Map([[PID, STARTED]]), resolvers);

    expect(out).toBe(before);
  });
});
