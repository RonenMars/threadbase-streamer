import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(__dirname, "..", "scripts", "lint-changed.sh");

let root: string;
let repo: string;
let bin: string;

function git(...args: string[]): void {
  const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

function commit(rel: string, body: string): void {
  const file = join(repo, rel);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, body);
  git("add", rel);
  git(
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@t",
    "-c",
    "core.hooksPath=/dev/null",
    "commit",
    "-q",
    "-m",
    `add ${rel}`,
  );
}

// A stand-in for `npx biome ...` that always fails, like biome does when every
// path it was handed is ignored. A run that reaches it exits 1.
function runScript(): { status: number | null; out: string } {
  // A Git shell alias uses Git's bundled shell on Windows, where PATH can point to WSL Bash.
  const r = spawnSync(
    "git",
    ["-c", 'alias.run-lint=!PATH="$PWD/../bin:$PATH" bash -s', "run-lint"],
    {
      cwd: repo,
      encoding: "utf8",
      input: readFileSync(SCRIPT, "utf8"),
    },
  );
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tb-lint-changed-"));
  repo = join(root, "repo");
  bin = join(root, "bin");
  mkdirSync(repo);
  mkdirSync(bin);
  writeFileSync(join(bin, "npx"), '#!/bin/sh\necho "fake npx: $*"\nexit 1\n');
  chmodSync(join(bin, "npx"), 0o755);
  git("init", "-q", "-b", "main");
  commit("README.md", "base\n");
  git("checkout", "-q", "-b", "topic");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("scripts/lint-changed.sh with nothing staged", () => {
  it("skips biome when the branch only changes files biome does not lint", () => {
    commit(".claude/skills/x/SKILL.md", "docs\n");
    const { status, out } = runScript();
    expect(out).toContain("skipping biome");
    expect(status).toBe(0);
  });

  it("skips biome for a lockfile-only branch, which biome ignores", () => {
    commit("package-lock.json", "{}\n");
    const { status, out } = runScript();
    expect(out).toContain("skipping biome");
    expect(status).toBe(0);
  });

  it("still runs biome when the branch changes a lintable file", () => {
    commit("src/a.ts", "export const a = 1;\n");
    const { status, out } = runScript();
    expect(out).toContain("fake npx: biome check --changed --since=main");
    expect(status).toBe(1);
  });

  it("runs biome for a css or json file too", () => {
    commit("public/site.css", "a{}\n");
    const { status, out } = runScript();
    expect(out).toContain("fake npx: biome check --changed");
    expect(status).toBe(1);
  });
});
