// Rebuilds `dist/` before the suite when it is older than the source it was
// built from.
//
// Some tests run the built bundle, not the source: `__tests__/e2e/mcp-e2e.test.ts`
// spawns `dist/cli.cjs`, because what it checks is a property of the bundle.
// Those tests skip only when `dist/` is absent, so a `dist/` left over from
// before a `git pull` is tested as if it were current, and a pulled change
// fails a test it does not break (the MCP tool list, after #1516).
//
// Wired into `pretest`. A missing `dist/cli.cjs` is left alone: a fresh clone
// and the CI jobs that never build skip those tests today, and still do.
//
// mtime is enough because git writes every file a pull, checkout or rebase
// touches with the current time, so any source change it brings in is newer
// than a build made before it.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// --root exists for the test: it points the check at a fabricated checkout.
const rootArg = process.argv.indexOf("--root");
const root =
  rootArg > 0 ? process.argv[rootArg + 1] : join(dirname(fileURLToPath(import.meta.url)), "..");

const bundle = join(root, "dist", "cli.cjs");
if (!existsSync(bundle)) process.exit(0);
const builtAt = statSync(bundle).mtimeMs;

// What `npm run build` reads. package.json is in the list because a release
// commit bumps its version, which the bundle carries.
const INPUT_FILES = ["package.json", "package-lock.json", "tsup.config.ts", "tsconfig.build.json"];

function newestInput() {
  let newest = { path: "", mtimeMs: 0 };
  const consider = (path) => {
    const mtimeMs = statSync(path).mtimeMs;
    if (mtimeMs > newest.mtimeMs) newest = { path, mtimeMs };
  };
  for (const file of INPUT_FILES) if (existsSync(join(root, file))) consider(join(root, file));
  const src = join(root, "src");
  if (existsSync(src)) {
    for (const entry of readdirSync(src, { recursive: true, withFileTypes: true })) {
      if (entry.isFile()) consider(join(entry.parentPath, entry.name));
    }
  }
  return newest;
}

const newest = newestInput();
if (newest.mtimeMs <= builtAt) process.exit(0);

console.error(`
⟳ dist/ is older than its source, rebuilding before the tests.

  Built:   ${new Date(builtAt).toISOString()}  dist/cli.cjs
  Changed: ${new Date(newest.mtimeMs).toISOString()}  ${newest.path}
`);

// Under `npm run`, reuse the npm that launched us: a bare `npm` from inside
// another npm run fails under npm 12 (docs/troubleshooting.md). Run directly,
// fall back to `npm` from PATH, which on Windows is `npm.cmd` and needs a shell.
const npmExecPath = process.env.npm_execpath;
const res = npmExecPath
  ? spawnSync(process.execPath, [npmExecPath, "run", "build"], { cwd: root, stdio: "inherit" })
  : spawnSync("npm", ["run", "build"], {
      cwd: root,
      stdio: "inherit",
      shell: process.platform === "win32",
    });

if (res.status === 0) process.exit(0);
console.error(`
✖ Rebuilding dist/ failed, so tests that run the bundle would test stale code.
  Fix the build, or delete dist/ to skip those tests.
`);
process.exit(1);
