import { ConversationScanner, search } from "@threadbase-sh/scanner";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConversationCache } from "../src/conversation-cache";
import { ScannerManager } from "../src/scanner-manager";

describe("search text survives a restart (#1311)", () => {
  let dir: string;
  let cache: ConversationCache;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "search-text-"));
    cache = ConversationCache.open(join(dir, "cache.db"), 3);
  });
  afterEach(() => {
    cache.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("round-trips bodies and drops ids that are gone", () => {
    cache.replaceSearchTexts(
      new Map([
        ["a", "alpha"],
        ["b", "beta"],
      ]),
    );
    cache.replaceSearchTexts(new Map([["a", "alpha2"]]));
    expect([...cache.getSearchTexts()]).toEqual([["a", "alpha2"]]);
  });

  it("a scanner built after persisting is seeded", () => {
    const m = new ScannerManager({ cache: () => cache } as never);
    cache.replaceSearchTexts(new Map([["x", "zebrafish"]]));
    const seeded = m.newScanner({ persistent: false });
    expect(seeded.exportSearchContents().get("x")).toBe("zebrafish");
    const empty = new ConversationScanner({ persistent: false });
    expect(empty.exportSearchContents().size).toBe(0);
  });

  it("a refreshed file's new text is stored, not just held in memory", async () => {
    const id = "019a0000-0000-7000-8000-000000000001";
    const file = join(dir, `rollout-2026-09-05T12-00-00-${id}.jsonl`);
    const line = (text: string, sec: number) =>
      `${JSON.stringify({
        timestamp: `2026-09-05T12:00:0${sec}.000Z`,
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
      })}\n`;
    writeFileSync(
      file,
      `${JSON.stringify({ type: "session_meta", payload: { id, cwd: dir } })}\n${line("first", 1)}`,
    );
    const m = new ScannerManager({
      scanProfiles: [],
      codexRoots: [dir],
      cursorRoots: [],
      directoryDebounceMs: 0,
      persistenceDisabled: true,
      cache: () => cache,
      cacheMonitor: () => null,
      projectsRepo: () => null,
      conversationsRepo: () => null,
      cacheMetadataRepo: () => null,
      trackCacheWrite: () => {},
    } as never);
    const scanner = new ConversationScanner({ persistent: false });
    m.track(scanner);
    await scanner.scan({ profiles: [], codexRoots: [dir] } as never);
    appendFileSync(file, line("quokkaword", 2));
    await m.refreshFileAfterWrite(scanner, file);
    expect([...cache.getSearchTexts().values()].join(" ")).toContain("quokkaword");
    await m.close();
  });
});

// Real scanner, real cache, and a new ScannerManager per "boot".
describe("search text across scanner boots (#1311)", () => {
  const KEPT = "9c1f0e2a-1111-4222-8333-444455556666";
  const DOOMED = "9c1f0e2a-7777-4222-8333-444455556666";
  let dir: string;
  let cache: ConversationCache;
  let profiles: object[];
  let managers: ScannerManager[];

  // The word sits mid-transcript, so only message-body search can find it.
  const write = (id: string, word: string) => {
    const texts = ["opening", "answer", `middle ${word} text`, "answer", "closing", "answer"];
    const lines = texts.map((text, n) => {
      const role = n % 2 ? "assistant" : "user";
      return JSON.stringify({
        type: role,
        sessionId: id,
        uuid: `${id}-${n}`,
        cwd: dir,
        timestamp: `2026-09-07T12:00:0${n}.000Z`,
        message: { role, content: [{ type: "text", text }] },
      });
    });
    const file = join(dir, "projects", "fixture", `${id}.jsonl`);
    writeFileSync(file, `${lines.join("\n")}\n`);
    return file;
  };
  const manager = () => {
    const m = new ScannerManager({
      scanProfiles: profiles,
      codexRoots: [],
      cursorRoots: [],
      directoryDebounceMs: 0,
      persistenceDisabled: false,
      cache: () => cache,
      cacheMonitor: () => null,
      projectsRepo: () => null,
    } as never);
    managers.push(m);
    return m;
  };
  // What the server does after a boot: scan, then cache the stats the next boot reads.
  const boot = async () => {
    const m = manager();
    const scanner = await m.get();
    cache.upsertFromScannerMeta([...scanner.getMetadataCache().values()] as never[]);
    return { m, scanner };
  };
  const hits = async (scanner: ConversationScanner, q: string) =>
    (await search(q, { include: "conversations", profiles } as never, scanner)).length;
  const stored = () => cache.getSearchTexts();
  const storedText = () => [...stored().values()].join(" ");

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "search-boot-"));
    mkdirSync(join(dir, "projects", "fixture"), { recursive: true });
    cache = ConversationCache.open(join(dir, "cache.db"), 3);
    profiles = [{ id: "t", label: "t", configDir: dir, enabled: true, emoji: "t" }];
    managers = [];
  });
  afterEach(async () => {
    for (const m of managers) await m.close();
    cache.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("the first scan stores the text, and a restart searches that stored copy", async () => {
    write(KEPT, "zebrafish");
    await boot();
    expect(storedText()).toContain("zebrafish");
    // A word that exists only in the stored copy proves the restart did not reparse.
    cache.upsertSearchText([...stored().keys()][0], "storedonlyword");
    const { scanner } = await boot();
    expect(await hits(scanner, "storedonlyword")).toBe(1);
  });

  it("an existing cache with no stored text is reparsed on the next boot", async () => {
    write(KEPT, "zebrafish");
    await boot();
    cache.replaceSearchTexts(new Map());
    const { scanner } = await boot();
    expect(await hits(scanner, "zebrafish")).toBe(1);
  });

  it("a rescan stores the text it found", async () => {
    write(KEPT, "zebrafish");
    const { m } = await boot();
    write(DOOMED, "narwhal");
    await m.rescanForRefresh();
    expect(storedText()).toContain("narwhal");
  });

  it.each([
    ["adopted", false],
    ["not adopted", true],
  ])("a warm-up scanner that is %s stores its text", async (_label, slotTaken) => {
    write(KEPT, "zebrafish");
    const m = manager();
    const warmup = m.newScanner({ persistent: false });
    await warmup.scan({ profiles, codexRoots: [] } as never);
    if (slotTaken) {
      await m.get();
      cache.replaceSearchTexts(new Map());
    }
    expect(m.adoptIfUnclaimed(warmup)).toBe(!slotTaken);
    expect(storedText()).toContain("zebrafish");
  });

  it("drops the stored text of a deleted transcript, and keeps the rest", async () => {
    write(KEPT, "zebrafish");
    const doomed = write(DOOMED, "narwhal");
    await boot();
    expect(stored().size).toBe(2);
    expect(storedText()).toContain("narwhal");
    rmSync(doomed);
    await boot();
    expect(stored().size).toBe(1);
    expect(storedText()).toContain("zebrafish");
  });
});

describe("033 clears search text stored before the scanner's extraction fixes", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "search-text-033-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("an upgraded cache drops old bodies once, then keeps new ones", () => {
    const path = join(dir, "cache.db");
    let cache = ConversationCache.open(path, 3);
    cache.replaceSearchTexts(new Map([["a", "old body"]]));
    // A cache from before 033: the old body is stored and 033 has not run.
    (cache as unknown as { db: import("better-sqlite3").Database }).db
      .prepare("DELETE FROM schema_migrations WHERE id = ?")
      .run("033_clear_conversation_search_text.sql");
    cache.close();

    cache = ConversationCache.open(path, 3);
    expect(cache.getSearchTexts().size).toBe(0);
    cache.upsertSearchText("a", "new body");
    cache.close();

    cache = ConversationCache.open(path, 3);
    expect([...cache.getSearchTexts()]).toEqual([["a", "new body"]]);
    cache.close();
  });
});
