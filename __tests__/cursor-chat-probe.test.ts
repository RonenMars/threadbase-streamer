import { type ChildProcess, spawn } from "child_process";
import { once } from "events";
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { resolveSessionIds } from "../src/process-discovery";
import { cursorChatForPid } from "../src/services/sessions/cursorChatProbe";
import type { DiscoveredProcess } from "../src/types";

const CHAT = "11111111-2222-3333-4444-555555555555";
const OTHER = "66666666-7777-8888-9999-aaaaaaaaaaaa";
const CWD_HASH = "0123456789abcdef0123456789abcdef";
const PID = 4321;

const store = (id: string) => `/Users/someone/.cursor/chats/${CWD_HASH}/${id}/store.db`;

/** `lsof -a -p <pid> -F n` output, shaped as captured from cursor-agent 2026.12.04. */
function lsof(...paths: string[]): string {
  return [`p${PID}`, "fcwd", "n/Users/someone/dev/foo", ...paths.flatMap((p) => ["f9", `n${p}`])]
    .join("\n")
    .concat("\n");
}

const TRACKING_DB = "/Users/someone/.cursor/ai-tracking/ai-code-tracking.db";

describe("cursorChatForPid", () => {
  const probe = (stdout: string) =>
    cursorChatForPid(PID, { platform: "darwin", run: async () => stdout });

  it("names the one chat whose store.db the pid holds open", async () => {
    const run = vi.fn(async () =>
      lsof(TRACKING_DB, `${store(CHAT)}-shm`, store(CHAT), `${store(CHAT)}-wal`, store(CHAT)),
    );
    await expect(cursorChatForPid(PID, { platform: "darwin", run })).resolves.toBe(CHAT);
    expect(run).toHaveBeenCalledWith(["-a", "-p", String(PID), "-F", "n", "-w"], 800);
  });

  it("is null with no chat open: before the first prompt, or after /new-chat", async () => {
    await expect(probe(lsof(TRACKING_DB))).resolves.toBeNull();
  });

  it("refuses to choose between two open chats", async () => {
    await expect(probe(lsof(store(CHAT), store(OTHER)))).resolves.toBeNull();
  });

  it.each([
    ["only a sidecar", `${store(CHAT)}-wal`],
    ["a store.db outside .cursor/chats", `/Users/someone/chats/${CWD_HASH}/${CHAT}/store.db`],
    ["a directory that is not an md5", `/Users/someone/.cursor/chats/foo/${CHAT}/store.db`],
    ["a chat that is not a uuid", `/Users/someone/.cursor/chats/${CWD_HASH}/notes/store.db`],
  ])("ignores %s", async (_name, path) => {
    await expect(probe(lsof(path))).resolves.toBeNull();
  });

  it("is null when lsof fails, as it does for a dead pid", async () => {
    await expect(
      cursorChatForPid(PID, {
        platform: "darwin",
        run: async () => {
          throw new Error("exit 1");
        },
      }),
    ).resolves.toBeNull();
  });

  it("is null on Windows without running anything", async () => {
    const run = vi.fn(async () => lsof(store(CHAT)));
    await expect(cursorChatForPid(PID, { platform: "win32", run })).resolves.toBeNull();
    expect(run).not.toHaveBeenCalled();
  });
});

describe("resolveSessionIds for an external Cursor process", () => {
  function proc(conversationId: string | null, pid = PID): DiscoveredProcess {
    return {
      pid,
      provider: "cursor",
      projectPath: "/Users/someone/dev/foo",
      projectName: "foo",
      branch: "main",
      conversationId,
      startedAt: new Date("2026-12-12T10:00:00Z"),
    };
  }
  const resolvers = (cursor: (pid: number) => Promise<string | null>) => ({
    claude: async () => null,
    codex: async () => null,
    codexTurn: async () => {
      throw new Error("codexTurn not stubbed");
    },
    codexScreen: async () => null,
    teammate: async () => null,
    cursor,
  });

  it("fills in the id argv did not state", async () => {
    const cursor = vi.fn(async () => CHAT);
    const [out] = await resolveSessionIds([proc(null)], new Map(), resolvers(cursor));
    expect(out).toEqual(proc(CHAT));
    expect(cursor).toHaveBeenCalledWith(PID);
  });

  it("keeps argv's id over the open store", async () => {
    const cursor = vi.fn(async () => CHAT);
    const [out] = await resolveSessionIds([proc(OTHER)], new Map(), resolvers(cursor));
    expect(out.conversationId).toBe(OTHER);
    expect(cursor).not.toHaveBeenCalled();
  });

  it("does not hand another provider's pid to the Cursor probe", async () => {
    const cursor = vi.fn(async () => CHAT);
    const copilot = { ...proc(null), provider: "copilot" as const };
    const [out] = await resolveSessionIds([copilot], new Map(), resolvers(cursor));
    expect(out).toEqual(copilot);
    expect(cursor).not.toHaveBeenCalled();
  });

  it("leaves the process as it was when the probe finds nothing or throws", async () => {
    for (const cursor of [
      async () => null,
      async () => {
        throw new Error("boom");
      },
    ]) {
      const [out] = await resolveSessionIds([proc(null)], new Map(), resolvers(cursor));
      expect(out).toEqual(proc(null));
    }
  });

  // The real lsof and the default resolvers, against a live then a killed pid.
  describe.skipIf(process.platform === "win32")("with a real open file", () => {
    let home: string;
    let path: string;
    let child: ChildProcess | undefined;

    beforeAll(() => {
      home = mkdtempSync(join(tmpdir(), "threadbase-cursor-probe-"));
      const dir = join(home, ".cursor", "chats", CWD_HASH, CHAT);
      mkdirSync(dir, { recursive: true });
      path = join(dir, "store.db");
      writeFileSync(path, "");
    });
    afterAll(() => {
      child?.kill("SIGKILL");
      rmSync(home, { recursive: true, force: true });
    });

    it("binds the holder, and nothing once it is closed", async () => {
      const fd = openSync(path, "r");
      try {
        // Retried: one lsof can outrun its deadline on a loaded box.
        await vi.waitFor(async () => {
          const [out] = await resolveSessionIds([proc(null, process.pid)]);
          expect(out.conversationId).toBe(CHAT);
        }, 10_000);
      } finally {
        closeSync(fd);
      }
      await expect(cursorChatForPid(process.pid)).resolves.toBeNull();
    });

    it("finds nothing for a pid that was killed", async () => {
      child = spawn(
        process.execPath,
        [
          "-e",
          "require('fs').openSync(process.argv[1]);console.log('open');setInterval(()=>{},1e3)",
          path,
        ],
        { stdio: ["ignore", "pipe", "ignore"] },
      );
      await once(child.stdout as NodeJS.ReadableStream, "data");
      const pid = child.pid as number;
      await vi.waitFor(async () => expect(await cursorChatForPid(pid)).toBe(CHAT), 10_000);
      child.kill("SIGKILL");
      await once(child, "exit");
      await expect(cursorChatForPid(pid)).resolves.toBeNull();
    });
  });
});
