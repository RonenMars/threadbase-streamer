import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const SCRIPT = join(__dirname, "..", "scripts", "check-dist-fresh.mjs");

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tb-dist-fresh-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const OLD = new Date("2026-01-01T00:00:00Z");
const NEW = new Date("2026-06-01T00:00:00Z");

function place(rel: string, at: Date, body = ""): string {
  const file = join(root, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, body);
  utimesSync(file, at, at);
  return file;
}

// A checkout whose "build" only drops a marker, so a rebuild is observable and cheap.
function checkout(buildScript: string): void {
  place("package.json", OLD, JSON.stringify({ name: "fixture", scripts: { build: buildScript } }));
}
const MARK_BUILT = `node -e "require('fs').writeFileSync('built','')"`;
const built = () => existsSync(join(root, "built"));

function run() {
  return spawnSync(process.execPath, [SCRIPT, "--root", root], { encoding: "utf8" });
}

describe("scripts/check-dist-fresh.mjs", () => {
  it("does nothing when there is no dist/cli.cjs", () => {
    checkout(MARK_BUILT);
    place("src/a.ts", NEW);
    expect(run().status).toBe(0);
    expect(built()).toBe(false);
  });

  it("does nothing when dist is newer than every input", () => {
    checkout(MARK_BUILT);
    place("src/mcp/a.ts", OLD);
    place("dist/cli.cjs", NEW);
    expect(run().status).toBe(0);
    expect(built()).toBe(false);
  });

  it("rebuilds and names the file when a nested source file is newer", () => {
    checkout(MARK_BUILT);
    place("dist/cli.cjs", OLD);
    const changed = place("src/mcp/list-flows.ts", NEW);
    const res = run();
    expect(res.status).toBe(0);
    expect(built()).toBe(true);
    expect(res.stderr).toContain(changed);
  });

  it("rebuilds when the lockfile is newer than dist", () => {
    checkout(MARK_BUILT);
    place("dist/cli.cjs", OLD);
    place("package-lock.json", NEW);
    expect(run().status).toBe(0);
    expect(built()).toBe(true);
  });

  it("fails when the rebuild fails", () => {
    checkout(`node -e "process.exit(2)"`);
    place("dist/cli.cjs", OLD);
    place("src/a.ts", NEW);
    const res = run();
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("Rebuilding dist/ failed");
  });
});
