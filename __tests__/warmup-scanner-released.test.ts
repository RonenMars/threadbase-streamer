import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import type { ConversationScanner } from "@threadbase-sh/scanner";
import { ScannerManager } from "../src/scanner-manager";
import { StreamerServer } from "../src/server";

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;

async function collected(ref: WeakRef<object>): Promise<boolean> {
  for (let i = 0; i < 3 && ref.deref(); i++) {
    await new Promise((resolve) => setImmediate(resolve));
    gc();
  }
  return !ref.deref();
}

// scanner-generations-released.test.ts covers ScannerManager alone; this one goes
// through the server's own boot, whose closures can hold the warm-up scanner.
describe("the boot warm-up scanner", () => {
  it("is released once a rescan replaces it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tb-warmup-released-"));
    let warmup: WeakRef<ConversationScanner> | undefined;
    const track = ScannerManager.prototype.track;
    // Patched by hand: vi.spyOn would keep the scanner alive in mock.calls.
    ScannerManager.prototype.track = function (scanner) {
      warmup = new WeakRef(scanner);
      track.call(this, scanner);
    };
    const server = new StreamerServer({
      port: 0,
      apiKey: "tb_test_warmup_released",
      localNoAuth: false,
      disableDb: true,
      cacheDir: join(dir, "cache"),
      runtimeDbPath: join(dir, "runtime.db"),
      browseRoot: dir,
      scanProfiles: [],
      codexRoots: [],
      cursorRoots: [],
      scannerPersistent: false,
    });
    try {
      await server.listen(0, { awaitReady: true });
      if (!warmup) throw new Error("warm-up never tracked a scanner");
      // Positive control: it is the live scanner, so it must still be reachable.
      expect(await collected(warmup)).toBe(false);
      await (
        server as unknown as { scannerManager: ScannerManager }
      ).scannerManager.rescanForRefresh();
      expect(await collected(warmup)).toBe(true);
    } finally {
      ScannerManager.prototype.track = track;
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
