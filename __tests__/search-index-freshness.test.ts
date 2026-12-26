import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConversationCache } from "../src/conversation-cache";
import { ScannerManager } from "../src/scanner-manager";

const id = "9c1f0e2a-0001-4222-8333-444455556666";

const line = (i: number, text: string) =>
  `${JSON.stringify({
    type: i % 2 ? "assistant" : "user",
    sessionId: id,
    uuid: `${id}-${i}`,
    cwd: "/work/repo",
    timestamp: new Date(Date.UTC(2026, 8, 7, 12, 0, i)).toISOString(),
    message: { role: i % 2 ? "assistant" : "user", content: [{ type: "text", text }] },
  })}\n`;

// Real scanner, real cache.db: a file changing after the scan is what search must catch up on.
describe("ScannerManager.refreshForSearch", () => {
  let dir: string;
  let file: string;
  let cache: ConversationCache;
  let manager: ScannerManager;

  const query = (q: string) => cache.searchIndex.query({ query: q, limit: 50, offset: 0 });
  const grow = (text: string) => {
    appendFileSync(file, line(2, text));
    manager.staleFiles.add(file);
  };

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "search-index-freshness-"));
    mkdirSync(join(dir, "projects", "fixture"), { recursive: true });
    file = join(dir, "projects", "fixture", `${id}.jsonl`);
    writeFileSync(file, line(0, "an ordinary first message"));
    cache = ConversationCache.open(join(dir, "cache.db"), 3, undefined, {});
    manager = new ScannerManager({
      scanProfiles: [{ id: "t", label: "t", configDir: dir, enabled: true, emoji: "t" }],
      codexRoots: [],
      cursorRoots: [],
      directoryDebounceMs: 0,
      persistenceDisabled: true,
      cache: () => cache,
      cacheMonitor: () => ({ pending: false }),
      projectsRepo: () => null,
      conversationsRepo: () => null,
      cacheMetadataRepo: () => null,
      trackCacheWrite: () => {},
    } as never);
    const scanner = await manager.get();
    cache.upsertFromScannerMeta([...scanner.getMetadataCache().values()] as never[]);
    await vi.waitFor(() => expect(cache.searchIndex.ready).toBe(true), { timeout: 5000 });
  });
  afterEach(async () => {
    await manager.close();
    cache.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("makes a message written after the scan searchable at once", async () => {
    grow("a pangolin walked in");
    // Control: nothing has applied the change yet.
    expect(query("pangolin")?.total).toBe(0);
    await manager.refreshForSearch();
    expect(query("pangolin")?.hits.map((h) => h.id)).toEqual([id]);
    expect(manager.staleFiles.size).toBe(0);
  });

  it("does nothing when no file changed", async () => {
    const refresh = vi.spyOn(manager, "refreshStaleFiles");
    await manager.refreshForSearch();
    expect(refresh).not.toHaveBeenCalled();
  });

  it("does not wait for a scan that is still running, and keeps the paths for it", async () => {
    (manager as unknown as { scannerReady: Promise<unknown> }).scannerReady = new Promise(() => {});
    const refresh = vi.spyOn(manager, "refreshStaleFiles");
    grow("a pangolin walked in");
    await manager.refreshForSearch();
    expect(refresh).not.toHaveBeenCalled();
    expect(manager.staleFiles.has(file)).toBe(true);
    expect(query("pangolin")?.total).toBe(0);
  });

  it("drops the work when a new scanner takes over while it waits", async () => {
    const refresh = vi.spyOn(manager, "refreshStaleFiles");
    grow("a pangolin walked in");
    const done = manager.refreshForSearch();
    manager.invalidate();
    await done;
    expect(refresh).not.toHaveBeenCalled();
    expect(manager.staleFiles.has(file)).toBe(true);
  });

  it("returns when the index is locked instead of retrying in a loop", async () => {
    const index = cache.searchIndex as unknown as { writeBatch: { immediate: () => void } };
    index.writeBatch = {
      immediate: () => {
        throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
      },
    };
    grow("a pangolin walked in");
    await manager.refreshForSearch();
    expect(manager.staleFiles.size).toBe(0);
  });

  it("leaves the paths alone when the scan failed", async () => {
    const failed = Promise.reject(new Error("scan failed"));
    failed.catch(() => {});
    (manager as unknown as { scannerReady: Promise<unknown> }).scannerReady = failed;
    grow("a pangolin walked in");
    await manager.refreshForSearch();
    expect(manager.staleFiles.has(file)).toBe(true);
  });
});
