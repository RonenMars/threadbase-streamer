import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import type { ConversationScanner } from "@threadbase-sh/scanner";
import { ScannerManager } from "../src/scanner-manager";

// Parses are held open so a test can swap scanners while one is in flight.
const parses = vi.hoisted(() => [] as Array<() => void>);
// Set `hold` to keep a scan open until the test calls `finish`.
const scans = vi.hoisted(() => ({ hold: false, finish: () => {} }));

vi.mock("@threadbase-sh/scanner", () => ({
  ConversationScanner: class {
    scan() {
      if (!scans.hold) return Promise.resolve([]);
      return new Promise<never[]>((resolve) => {
        scans.finish = () => resolve([]);
      });
    }
    getMetadataCache() {
      return new Map();
    }
    refreshFile() {
      return new Promise<null>((resolve) => parses.push(() => resolve(null)));
    }
    close() {
      return Promise.resolve();
    }
  },
}));

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;

/** True once nothing strongly references the target. */
async function collected(ref: WeakRef<object>): Promise<boolean> {
  for (let i = 0; i < 3 && ref.deref(); i++) {
    // A WeakRef keeps its target alive until the current job ends.
    await new Promise((resolve) => setImmediate(resolve));
    gc();
  }
  return !ref.deref();
}

const finishParse = () => parses.shift()?.();

function makeManager(): ScannerManager {
  return new ScannerManager({
    scanProfiles: [],
    codexRoots: [],
    cursorRoots: [],
    directoryDebounceMs: 0,
    persistenceDisabled: false,
    cache: () => null,
    cacheMonitor: () => null,
    projectsRepo: () => null,
    conversationsRepo: () => null,
    cacheMetadataRepo: () => null,
    trackCacheWrite: () => {},
  });
}

const FILE = "/tmp/tb-retention-fixture/a.jsonl";

describe("a superseded scanner is not kept reachable", () => {
  let manager: ScannerManager;

  beforeEach(() => {
    parses.length = 0;
    scans.hold = false;
    manager = makeManager();
  });

  // Each helper keeps its strong reference inside its own frame, so only a
  // WeakRef reaches the test body.
  async function refreshOnCurrent() {
    const scanner = await manager.get();
    const done = manager.refreshFileForRead(scanner, FILE);
    finishParse();
    await done;
    return new WeakRef(scanner);
  }

  it("positive control: the current scanner stays reachable", async () => {
    expect(await collected(await refreshOnCurrent())).toBe(false);
  });

  // A detail request can refresh a file while the first scan is still running.
  it("but a refresh made while it was building still throttles the next read", async () => {
    scans.hold = true;
    const build = manager.get();
    const building = manager.current as ConversationScanner;
    const done = manager.refreshFileForRead(building, FILE);
    finishParse();
    await done;
    scans.finish();
    await build;
    await expect(manager.refreshFileForRead(building, FILE)).resolves.toMatchObject({
      outcome: "skipped",
    });
  });

  it("after a full rescan, for a file refreshed before it", async () => {
    const old = await refreshOnCurrent();
    await manager.rescanForRefresh();
    expect(await collected(old)).toBe(true);
  });

  it("after invalidate() and a rebuild", async () => {
    const old = await refreshOnCurrent();
    manager.invalidate();
    await manager.get();
    expect(await collected(old)).toBe(true);
  });

  it("when a refresh and its queued follow-up are in flight across the swap", async () => {
    async function start() {
      const scanner = await manager.get();
      return {
        old: new WeakRef(scanner),
        active: manager.refreshFileAfterWrite(scanner, FILE),
        queued: manager.refreshFileAfterWrite(scanner, FILE),
      };
    }
    const { old, active, queued } = await start();
    await manager.rescanForRefresh();
    finishParse();
    await active;
    finishParse();
    await expect(queued).resolves.toEqual({ outcome: "refreshed", meta: null });
    expect(await collected(old)).toBe(true);
  });

  it("when a caller still holding it refreshes after the swap", async () => {
    async function lateRefresh() {
      const scanner = await manager.get();
      await manager.rescanForRefresh();
      const done = manager.refreshFileForRead(scanner, FILE);
      finishParse();
      await done;
      return new WeakRef(scanner);
    }
    expect(await collected(await lateRefresh())).toBe(true);
  });

  // The server builds and tracks the warm-up scanner itself.
  function warmUp(claimedFirst: boolean) {
    const scanner = manager.newScanner();
    manager.track(scanner);
    if (claimedFirst) manager.adoptIfUnclaimed({} as ConversationScanner);
    expect(manager.adoptIfUnclaimed(scanner)).toBe(!claimedFirst);
    return new WeakRef(scanner);
  }

  it("when it was the adopted warm-up scanner", async () => {
    const old = warmUp(false);
    await manager.rescanForRefresh();
    expect(await collected(old)).toBe(true);
  });

  it("when it was a warm-up scanner that lost the slot", async () => {
    expect(await collected(warmUp(true))).toBe(true);
  });

  it("holds one scanner after several rescans", async () => {
    for (let i = 0; i < 5; i++) await manager.rescanForRefresh();
    expect((manager as unknown as { allScanners: Set<unknown> }).allScanners.size).toBe(1);
  });
});
