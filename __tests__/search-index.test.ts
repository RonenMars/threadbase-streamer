import {
  type ConversationMeta,
  ConversationScanner,
  SEARCH_DOC_VERSION,
} from "@threadbase-sh/scanner";
import Database from "better-sqlite3";
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConversationCache } from "../src/conversation-cache";
import { ScannerManager } from "../src/scanner-manager";
import { canonicalizeFilePath } from "../src/utils/canonicalizeFilePath";

const A = "9c1f0e2a-1111-4222-8333-444455556666";
const B = "9c1f0e2a-7777-4222-8333-444455556666";
const FULL_ERROR = Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" });

// Real scanner, real cache.db, and a new ScannerManager per "boot".
describe("conversation search index", () => {
  let dir: string;
  let cache: ConversationCache;
  let profiles: object[];
  let managers: ScannerManager[];
  let alertPending: boolean;

  const fileOf = (id: string) => join(dir, "projects", "fixture", `${id}.jsonl`);
  const write = (
    id: string,
    word: string,
    { messages = 4, extra = {} }: { messages?: number; extra?: object } = {},
  ) => {
    const lines = Array.from({ length: messages }, (_, n) => {
      const role = n % 2 ? "assistant" : "user";
      return JSON.stringify({
        type: role,
        sessionId: id,
        uuid: `${id}-${n}`,
        cwd: dir,
        timestamp: new Date(Date.UTC(2026, 8, 7, 12, 0, n)).toISOString(),
        message: {
          role,
          content: [
            { type: "text", text: n === 0 ? `${word} opening` : `filler ${n} `.repeat(20) },
          ],
        },
        ...extra,
      });
    });
    writeFileSync(fileOf(id), `${lines.join("\n")}\n`);
    return fileOf(id);
  };
  const openCache = (options = {}) =>
    ConversationCache.open(join(dir, "cache.db"), 3, undefined, options);
  const db = () => (cache as unknown as { db: Database.Database }).db;
  const docs = () =>
    db()
      .prepare("SELECT doc_id, file_path, mtime_ms, doc_version FROM conversation_fts_docs")
      .all() as Array<{ doc_id: number; file_path: string; mtime_ms: number; doc_version: number }>;
  const hits = (q: string) =>
    db().prepare("SELECT rowid FROM conversation_fts WHERE conversation_fts MATCH ?").all(q).length;
  const marker = () =>
    (
      db().prepare("SELECT doc_version AS v FROM conversation_fts_state").get() as
        | { v: number }
        | undefined
    )?.v;
  const indexOf = () =>
    cache.searchIndex as unknown as { pending: Map<string, unknown>; retryMs: number };
  const drained = () => vi.waitFor(() => expect(indexOf().pending.size).toBe(0), { timeout: 5000 });

  const manager = () => {
    const m = new ScannerManager({
      scanProfiles: profiles,
      codexRoots: [],
      cursorRoots: [],
      directoryDebounceMs: 0,
      persistenceDisabled: true,
      cache: () => cache,
      cacheMonitor: () => ({ pending: alertPending }),
      projectsRepo: () => null,
      conversationsRepo: () => null,
      cacheMetadataRepo: () => null,
      trackCacheWrite: () => {},
    } as never);
    managers.push(m);
    return m;
  };
  const boot = async () => {
    const m = manager();
    const scanner = await m.get();
    cache.upsertFromScannerMeta([...scanner.getMetadataCache().values()] as never[]);
    await drained();
    return { m, scanner };
  };
  // The file paths the hook reported, i.e. the files a boot parsed.
  const parsedBy = async (run: () => Promise<unknown>) => {
    const spy = vi.spyOn(cache.searchIndex, "enqueue");
    await run();
    const paths = spy.mock.calls.map(([meta]) => meta.filePath).sort();
    spy.mockRestore();
    return paths;
  };
  const metaFor = (id: string, over: Partial<ConversationMeta> = {}) =>
    ({
      id,
      filePath: fileOf(id),
      sessionId: id,
      sessionName: "",
      projectName: "p",
      gitBranch: null,
      model: null,
      toolNames: [],
      isSubagent: false,
      isTeammate: false,
      ...over,
    }) as ConversationMeta;
  const doc = (text: string) => ({ text, thinking: "", tools: "" });
  const put = (text: string, mtimeMs: number, over: Partial<ConversationMeta> = {}, id = A) =>
    cache.searchIndex.enqueue(metaFor(id, over), doc(text), { mtimeMs, size: 10 });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "search-index-"));
    mkdirSync(join(dir, "projects", "fixture"), { recursive: true });
    cache = openCache();
    profiles = [{ id: "t", label: "t", configDir: dir, enabled: true, emoji: "t" }];
    managers = [];
    alertPending = false;
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const m of managers) await m.close();
    cache.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("034 stores the column weights in the index", () => {
    expect(db().prepare("SELECT v FROM conversation_fts_config WHERE k = 'rank'").get()).toEqual({
      v: "bm25(10.0, 2.0, 1.0, 5.0, 5.0, 5.0, 3.0, 1.0, 1.0)",
    });
  });

  describe("writing", () => {
    it("indexes the whole conversation, beyond the old 5,000-character body", async () => {
      write(A, "zebrafish", { messages: 200 });
      await boot();
      expect(docs()).toHaveLength(1);
      expect(hits("zebrafish")).toBe(1);
      expect([...cache.getSearchTexts().values()].join(" ")).not.toContain("zebrafish");
    });

    it("skips the same version and replaces on a newer one", async () => {
      put("alpha", 1000);
      await drained();
      put("ignored", 1000);
      expect(indexOf().pending.size).toBe(0);
      put("beta", 2000);
      await drained();
      expect(docs()).toHaveLength(1);
      expect([hits("alpha"), hits("ignored"), hits("beta")]).toEqual([0, 0, 1]);
    });

    it.each([
      ["stored", true],
      ["queued", false],
    ])("drops an older version that arrives after a newer %s one", async (_label, flushed) => {
      write(A, "x");
      put("newer", 2000);
      if (flushed) await drained();
      put("older", 1000);
      await drained();
      expect([hits("newer"), hits("older")]).toEqual([1, 0]);
    });

    it("accepts an older version when the file on disk really is older", async () => {
      put("newer", Date.now() + 60_000);
      await drained();
      const file = write(A, "restored");
      utimesSync(file, new Date(1000), new Date(1000));
      const { mtimeMs, size } = statSync(file);
      cache.searchIndex.enqueue(metaFor(A), doc("restored"), { mtimeMs, size });
      await drained();
      expect([hits("newer"), hits("restored")]).toEqual([0, 1]);
    });

    it.each([{ isSubagent: true }, { isTeammate: true }])(
      "never indexes %o, and drops the document of a file that becomes one",
      async (flag) => {
        put("never", 1000, flag, B);
        put("before", 1000);
        await drained();
        expect(docs().map((d) => d.file_path)).toEqual([canonicalizeFilePath(fileOf(A))]);
        put("after", 2000, flag);
        await drained();
        expect(docs()).toEqual([]);
        expect(hits("before")).toBe(0);
      },
    );

    it("never indexes an agent transcript, or parses it again for lacking a document", async () => {
      cache.close();
      cache = openCache({ filterAgentConversations: true });
      const file = write(A, "robot", { extra: { entrypoint: "sdk-cli" } });
      await boot();
      expect(docs()).toEqual([]);
      const { mtimeMs, size } = statSync(file);
      expect(cache.searchIndex.needs(metaFor(A), { mtimeMs, size })).toBe(false);
    });

    it("re-indexes one refreshed file", async () => {
      const file = write(A, "zebrafish");
      const { m, scanner } = await boot();
      write(A, "narwhal", { messages: 6 });
      await m.refreshFileAfterWrite(scanner, file);
      await drained();
      expect([hits("zebrafish"), hits("narwhal")]).toEqual([0, 1]);
    });
  });

  describe("deleting", () => {
    it("removes the document on unlink, but not on a change event", async () => {
      const file = write(A, "zebrafish");
      await boot();
      cache.invalidateByFilePath(file, { skipIfTailed: true });
      await drained();
      expect(docs()).toHaveLength(1);
      cache.invalidateByFilePath(file);
      await drained();
      expect(docs()).toEqual([]);
      expect(hits("zebrafish")).toBe(0);
    });

    it("removes the document when a refresh finds no conversation left", async () => {
      const file = write(A, "zebrafish");
      const { m, scanner } = await boot();
      writeFileSync(file, "");
      await m.refreshFileAfterWrite(scanner, file);
      await drained();
      expect(docs()).toEqual([]);
    });

    it.each([
      ["tailed", true],
      ["untailed", false],
    ])("pruneGhostFiles removes the document of a %s ghost", async (_label, tailed) => {
      const file = write(A, "zebrafish");
      await boot();
      write(B, "narwhal");
      await boot();
      const { id } = db()
        .prepare("SELECT id FROM conversation_meta WHERE file_path = ?")
        .get(canonicalizeFilePath(file)) as { id: string };
      if (tailed) cache.populateTailFromFile(id, file);
      const isTailed = db()
        .prepare("SELECT count(*) AS n FROM conversation_tail WHERE conversation_id = ?")
        .get(id) as { n: number };
      expect(isTailed.n > 0).toBe(tailed);
      rmSync(file);
      cache.pruneGhostFiles();
      await drained();
      expect([hits("zebrafish"), hits("narwhal")]).toEqual([0, 1]);
    });

    it("garbage-collects only row-less documents whose file is gone", async () => {
      write(A, "x");
      put("kept", 1000);
      put("gone", 1000, {}, B);
      await drained();
      put("queued and gone", 1000, {}, "c");
      cache.pruneGhostFiles();
      await drained();
      expect([hits("kept"), hits("gone")]).toEqual([1, 0]);
    });

    it("a full rescan removes a deleted file's document, unless an alert is pending", async () => {
      const file = write(A, "zebrafish");
      for (const n of [1, 2, 3, 4]) write(`${B.slice(0, -1)}${n}`, "narwhal");
      const { m } = await boot();
      rmSync(file);
      alertPending = true;
      await m.reconcileFromDisk();
      await drained();
      expect(hits("zebrafish")).toBe(1);
      alertPending = false;
      await m.reconcileFromDisk();
      await drained();
      expect([hits("zebrafish"), hits("narwhal")]).toEqual([0, 4]);
    });

    it("a delete replaces a queued document instead of being written back", async () => {
      put("queued", 1000);
      cache.searchIndex.remove(fileOf(A));
      await drained();
      expect(docs()).toEqual([]);
    });

    it("a file that comes back unchanged right after a delete is indexed again", async () => {
      put("phoenix", 1000);
      await drained();
      cache.searchIndex.remove(fileOf(A));
      put("phoenix", 1000);
      await drained();
      expect(hits("phoenix")).toBe(1);
    });
  });

  describe("backfill and the completeness marker", () => {
    it("parses only the files without a current document", async () => {
      const a = write(A, "zebrafish");
      const b = write(B, "teammate", { extra: { teamName: "t" } });
      await boot();
      expect(await parsedBy(boot)).toEqual([]);
      db().exec("DELETE FROM conversation_fts_docs; DELETE FROM conversation_fts;");
      expect(await parsedBy(boot)).toEqual([a]);
      expect(hits("zebrafish")).toBe(1);
      db().exec("UPDATE conversation_fts_docs SET doc_version = 0");
      expect(await parsedBy(boot)).toEqual([a]);
      expect(await parsedBy(boot)).toEqual([]);
      db().exec("UPDATE conversation_fts_docs SET doc_version = 99");
      expect(await parsedBy(boot)).toEqual([]);
      expect(docs().map((d) => d.file_path)).not.toContain(canonicalizeFilePath(b));
    });

    it("is ready only after a full scan, and stays ready across a reopen", async () => {
      write(A, "zebrafish");
      const m = manager();
      const scanner = m.newScanner({ persistent: false });
      await scanner.scan({ profiles, codexRoots: [] } as never);
      await drained();
      expect([cache.searchIndex.ready, marker()]).toEqual([false, undefined]);
      m.adoptIfUnclaimed(scanner);
      expect([cache.searchIndex.ready, marker()]).toEqual([true, SEARCH_DOC_VERSION]);
      cache.close();
      cache = openCache();
      expect(cache.searchIndex.ready).toBe(true);
    });

    it("does not lower a newer version's marker", async () => {
      write(A, "zebrafish");
      db().exec("INSERT INTO conversation_fts_state VALUES (1, 99, 1)");
      await boot();
      expect(marker()).toBe(99);
    });

    it.each([
      ["clearAll", () => cache.clearAll()],
      ["invalidate", () => cache.invalidate()],
    ])("%s clears the marker and keeps the documents; a rescan restores it", async (_l, wipe) => {
      write(A, "zebrafish");
      const { m } = await boot();
      const before = docs();
      wipe();
      expect([cache.searchIndex.ready, marker()]).toEqual([false, undefined]);
      expect(docs()).toEqual(before);
      await m.rescanForRefresh();
      await drained();
      expect([cache.searchIndex.ready, marker()]).toEqual([true, SEARCH_DOC_VERSION]);
      expect(docs()).toEqual(before);
    });

    it("a scan that started before the rows were wiped does not mark it complete", async () => {
      const finish = cache.searchIndex.beginScan();
      cache.clearAll();
      finish();
      expect(marker()).toBeUndefined();
    });
  });

  describe("failures", () => {
    const busyTimeout = () => db().pragma("busy_timeout", { simple: true });

    it("keeps the batch and backs off while another process holds the lock", async () => {
      const timeout = busyTimeout();
      const other = new Database(join(dir, "cache.db"));
      other.exec("BEGIN IMMEDIATE");
      put("patient", 1000);
      await vi.waitFor(() => expect(indexOf().retryMs).toBe(1000));
      expect(indexOf().pending.size).toBe(1);
      expect(busyTimeout()).toBe(timeout);
      other.exec("COMMIT");
      other.close();
      await drained();
      expect(hits("patient")).toBe(1);
      expect([indexOf().retryMs, busyTimeout()]).toEqual([0, timeout]);
    });

    it("a full queue drops documents and blocks the marker until a later scan", async () => {
      const finish = cache.searchIndex.beginScan();
      for (let n = 0; n <= 2000; n++) put("w", 1000, {}, `f${n}`);
      expect(indexOf().pending.size).toBe(2000);
      finish();
      await drained();
      expect([docs().length, marker()]).toEqual([2000, undefined]);
      cache.searchIndex.beginScan()();
      expect(marker()).toBe(SEARCH_DOC_VERSION);
    });

    it("a full disk stops writing without re-parsing everything on each scan", async () => {
      const a = write(A, "zebrafish");
      const { m } = await boot();
      vi.spyOn(
        cache.searchIndex as unknown as { writeOne: () => void },
        "writeOne",
      ).mockImplementation(() => {
        throw FULL_ERROR;
      });
      put("nospace", Date.now() + 60_000);
      await vi.waitFor(() => expect(cache.searchIndex.ready).toBe(false));
      expect(marker()).toBeUndefined();
      db().exec("DELETE FROM conversation_fts_docs");
      const { mtimeMs, size } = statSync(a);
      expect(cache.searchIndex.needs(metaFor(A), { mtimeMs, size })).toBe(false);
      expect(await parsedBy(() => m.rescanForRefresh())).toEqual([]);
      expect(marker()).toBeUndefined();
    });

    it("a corrupt index is rebuilt and refilled by the next scan", async () => {
      write(A, "zebrafish");
      await boot();
      cache.close();
      const damaged = new Database(join(dir, "cache.db"));
      damaged.unsafeMode(true);
      damaged.exec("UPDATE conversation_fts_data SET block = x'00'");
      damaged.close();
      cache = openCache();
      put("trigger", Date.now() + 60_000);
      await vi.waitFor(() => expect(marker()).toBeUndefined());
      expect([docs().length, cache.searchIndex.ready]).toEqual([0, false]);
      await boot();
      expect([hits("zebrafish"), cache.searchIndex.ready]).toEqual([1, true]);
    });

    it("a document that cannot be written is skipped, not retried forever", async () => {
      const finish = cache.searchIndex.beginScan();
      cache.searchIndex.enqueue(metaFor(A, { projectName: {} as never }), doc("bad"), {
        mtimeMs: 1000,
        size: 1,
      });
      finish();
      await drained();
      put("good", 1000, {}, B);
      await drained();
      expect([docs().length, hits("good"), marker()]).toEqual([1, 1, undefined]);
    });

    it("closing the cache drops the queue", async () => {
      put("late", 1000);
      cache.close();
      expect(indexOf().pending.size).toBe(0);
      cache = openCache();
      expect(docs()).toEqual([]);
    });
  });

  it("a scanner built without a cache has no hook", () => {
    const m = new ScannerManager({ cache: () => null, persistenceDisabled: true } as never);
    expect(m.newScanner()).toBeInstanceOf(ConversationScanner);
  });
});
