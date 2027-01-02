# Troubleshooting Guide

Collected from fixed bugs, deploy incidents, and CLAUDE.md/SKILL.md history. Each section describes a symptom, its root cause, and the fix. Use this before digging into source.

---

## Session list / cache issues

### Stale `disc_*` or `ses_*` sessions appearing in the list after a server upgrade

**When:** After deploying a new streamer version, the mobile session list shows sessions with old-format IDs (`disc_12345`, `ses_abc`) that 404 when opened.
**Cause:** The SQLite conversation cache (`~/.threadbase/cache/cache.db`) still holds rows written by the previous server version. The new server serves the cached list but can't find matching JSONL files because the IDs don't correspond to real filenames.
**Fix:** Clear the cache and restart — the server will rebuild it from JSONL files on disk:

```sh
node ~/.threadbase/cli.js cache clear
# then restart the server
node ~/.threadbase/cli.js serve
```

Or manually:
```sh
rm ~/.threadbase/cache/cache.db*
```

### Tool results render as user messages in a client

**When:** A conversation view marks far more messages as "sent by the user" than the user actually typed — tool output, file reads and command results all appear styled as user turns.

**Cause:** `role: "user"` in a Claude Code JSONL does **not** mean "the human typed this". Claude records every tool result as a `user`-role message, because that is how the tool result is fed back to the model. The API surfaces the JSONL faithfully, so `GET /api/conversations/:id` returns them with `role: "user"` too.

The ratio is not marginal. One real conversation (`2b3ad531`, 1292 messages):

| `role` | `is_tool_result` | count |
|---|---|---|
| `user` | `true` | **467** |
| `user` | `false` | **14** |
| `assistant` | `false` | 811 |

**97% of the `role: "user"` messages were tool results.** A client that styles on `role === "user"` alone mis-marks all 467.

**Fix:** Filter on `is_tool_result` as well — it is returned on every message for exactly this purpose:

```ts
const isHumanTurn = m.role === "user" && !m.is_tool_result;
```

**Also worth knowing:** even `is_tool_result: false` user-role entries are not all typed by a human. Claude injects some itself — `[Request interrupted by user]`, skill-preamble blocks (`Base directory for this skill: …`), and `<task-notification>` blocks all land as `user`-role entries with no tool-result flag. There is no field that marks these. The authoritative record of what a human actually submitted is the PTY's own `inputHistory`, recorded in `writeSubmit()` and delivered as `userMessages` on the `terminal_replay` WebSocket message sent when a client subscribes to a live session — not the JSONL. Two caveats: it is capped at `INPUT_HISTORY_MAX` (50, oldest dropped), and it only exists while the PTY is alive, so a resumed or rehydrated session has none.

**Not applicable to the terminal view.** Raw PTY output carries no roles at all — the only signal there is the `❯` glyph Claude paints, which is a rendering heuristic that wrapping and repaints can defeat. Role-based styling only works in the conversation view.

### `Startup cache warm-up failed: FOREIGN KEY constraint failed`

**When:** Recurring warning in `~/.threadbase/logs/{stdout,stderr}.log` (tail with `tb-streamer service logs`) at every server start. Logged at level `40` (warn) with `event: cache.warmup_failed`. Streamer continues to serve `/healthz`, the conversation list, and PTY sessions normally — this is non-blocking.

**Symptom example:**
```
{"level":40,"time":"2026-05-24T15:24:12.418Z","service":"tb-streamer","component":"server","error":"FOREIGN KEY constraint failed","event":"cache.warmup_failed","msg":"Startup cache warm-up failed: FOREIGN KEY constraint failed"}
```

**Cause:** Suspected SQLite FK-ordering bug during startup cache warm-up. The warm-up path tries to write `conversation_meta` rows whose `project_id` references rows in `projects` that haven't been inserted yet — likely an ordering issue in `services/conversations/refreshConversationCache.ts` ⟶ `services/projects/ensureProjectsForConversations.ts`. The error is caught (level 40 not 50), logged, and execution continues without the warm-up succeeding. The cache then rebuilds incrementally on demand via the watcher + `shouldRefreshProjectsFromHdd` gate, so user-visible functionality is unaffected — just slower cold-start performance until the cache catches up.

**Fix:** Not yet root-caused. Open question — possibly: (a) wrap warm-up in an explicit transaction with project upserts ordered before conversation inserts, (b) defer FK enforcement during warm-up with `PRAGMA defer_foreign_keys = ON`, or (c) skip the warm-up entirely and rely solely on the lazy watcher-driven cache rebuild. None of these have been investigated in detail.

**Workaround:** None needed. The streamer functions correctly despite the warning. Worth a focused debug session when the FK enforcement is touched for other reasons, but does not require urgent attention.

**First observed:** 2026-05-23 (multiple occurrences). Not introduced by the scanner-goes-public migration (2026-05-24) — predates it.

---

## A PR can validate its own workflow change — `pull_request` evaluates the workflow from the PR HEAD

**Symptom / question:** you are changing `.github/workflows/ci.yml` — a gate condition, a job, a trigger
— and cannot tell whether the PR's own checks are running the new file or the one still on `main`. If it
were the base branch's copy, a workflow change would only be testable *after* merging it, which is the
worst possible place to discover it is wrong.

**Answer: the PR's own run uses the PR's version.** For `pull_request` events GitHub evaluates the
workflow from the head, so a gate change is testable before it lands.

**Evidence from this repository, so it can be re-derived rather than believed.** `#340`
(`ci: give main the cross-platform smoke job`) introduced the `smoke:` job:

```bash
git show 28da612^:.github/workflows/ci.yml | grep -c 'smoke:'   # 0 — the base branch had none
git show 28da612:.github/workflows/ci.yml  | grep -c 'smoke:'   # 1 — #340 added it
gh pr checks 340 | grep -i smoke                                # both jobs ran, and passed
```

`Smoke (macos-latest)` and `Smoke (windows-latest)` ran on `#340`'s own PR. Those jobs existed nowhere
but the PR head, so they cannot have come from the base.

**How to re-derive it for a gate change specifically**, where the observable is less obvious: the `gate`
job's script is inline in `ci.yml`, and it emits `::notice title=CI skipped::…` with fixed text. Change
that text in a PR and read that PR's **own** Gate log — the log shows which script actually ran, which is
the artefact. Do not infer it from the file on `main`.

**Independently established in tb-mobile** (`#529`, documented as `#536`) by the same method: its Gate
job's log showed the new script running while `main` still carried the old one. Two repositories, two
runners, same behaviour.

## Deploy failures

### `Cannot find module` on lint or build

**When:** Fresh clone, or a branch that added new packages.
**Cause:** `node_modules` is missing or stale.
**Fix:** Run `npm install` before `npm run deploy` / `npm run deploy:windows`. The `postinstall` script also patches `qrcode-terminal` and sets execute permissions on the `node-pty` prebuild — skip it and the build will fail later.

---

### Healthcheck fails with `ENOENT … migrations`

**When:** Server starts but crashes immediately; `dist/migrations/` cannot be found at runtime.
**Cause:** The deploy script copied migrations to the wrong path. Node resolves `__dirname` from the *real* file path, not the symlink source:
- **macOS/Linux**: `cli.js` is a symlink → `__dirname` = `~/.threadbase/releases/` → migrations must be at `~/.threadbase/releases/migrations/`
- **Windows**: `cli.js` is a real copy at the install root → `__dirname` = `~/.threadbase/` → migrations must be at `~/.threadbase/migrations/`

**Fix:** Confirm the deploy script copies to the correct platform-specific path. On Windows this is `$installDir\migrations\`, not `$releasesDir\migrations\`.

**Note:** As of the projects refactor, `dist/migrations/` contains the **SQLite** migrations consumed by `ConversationCache.open()` (projects table, project_id columns, cache_metadata). The Postgres migrations now live at `src/db/pg-migrations/` → `dist/pg-migrations/` and are not currently shipped by the deploy scripts; see CLAUDE.md "Build notes".

---

### `Cannot find module 'pg'` at runtime

**When:** Deployed CLI crashes on any DB-backed operation.
**Cause:** The deployed CLI lives in `~/.threadbase/releases/` with no `node_modules`. Only `node-pty` is declared external in tsup (native module). `pg` and every other dependency must be bundled.
**Fix:** Verify `tsup.config.ts` lists `node-pty` as the only external for the CLI entry. If `pg` appears in `external`, remove it and rebuild.

---

### `Cannot find module 'bindings'` at runtime (after adding a native dependency)

**When:** Deployed CLI crashes with `Error: Cannot find module 'bindings'` when a new native addon (e.g. `better-sqlite3`) was added.
**Cause:** Native addons declared as `external` in tsup are copied to `~/.threadbase/node_modules/<package>` by the deploy script, but their transitive dependencies (e.g. `bindings`, `file-uri-to-path` for `better-sqlite3`) are not automatically included. Node resolves them from the same `node_modules` tree, so they must also be present.
**Fix:** Add the missing transitive packages to the deploy script's copy loop alongside the native addon. If you add another native dependency in future, check what it requires with `node -e "require('<package>')"` in the repo root and add any missing modules to the copy loop.

**No longer applies to `better-sqlite3`.** v12 needed `bindings` and `file-uri-to-path`; v13 depends only on `node-addon-api`, which is compile-time headers — the prebuilt binary requires nothing but `fs` and `path` at runtime, and works when copied on its own. The `bindings` / `file-uri-to-path` entries still in the deploy loops are dead, and harmless only because each loop guards on the directory existing.

---

### `npm ci` fails on Windows with `gyp ERR! find VS` for `better-sqlite3`

**When:** Any install that lets package install scripts run, on a machine without a C++ toolchain. Seen on `Smoke (windows-latest)`, and on `Build win32-x64` in the **release** workflow — which had no `--ignore-scripts` until 2026-09-05 and rode npm's default instead. That default is not stable: the same job installed clean at 21:15 and died in `node-gyp rebuild` (exit `3221226505`, crashing at the header fetch rather than reaching `gyp ERR! find VS`) at 01:22 with nothing in the repo changed, so the release for #781 never cut and a merged fix sat on `main` unpublished. A green history here means the coin kept landing the same way, not that the job is safe.
**Cause:** `better-sqlite3` v13 declares **no** `install` script. npm sees the `binding.gyp` it ships and *synthesises* `node-gyp rebuild` as an implicit install step, so it compiles from source and ignores the prebuilt binary already in the tarball. That needs Visual Studio, which the runner does not have. v12 never hit this because its explicit `install: prebuild-install || node-gyp rebuild` overrode the implicit gyp and downloaded a binary instead.
**Fix:** Install with `--ignore-scripts`, then re-run the two scripts that matter by hand (see below). Nothing in this repo needs a compiler — `better-sqlite3` and `node-pty` both ship prebuilds.

> Note `--ignore-scripts=false` is **not** a workaround: it only forces scripts on. Whether they run by default depends on the npm major (npm 12 blocks package install scripts, npm 10 does not), so the flag's absence guarantees nothing either way.

### A local `npm install` dies in `node-gyp rebuild` — upgrade npm to 12 {#local-install-npm-12}

**When:** A plain `npm install` in a dev checkout on a machine with no C++ toolchain, running npm 11 or older. It fails exactly the way CI used to, ending in `gyp ERR! find VS ... Could not find any Visual Studio installation to use` with `npm error path ...\node_modules\better-sqlite3`. VS2017 Build Tools alone does not count — node-gyp refuses it above Node 21 (`not looking for VS2017 as it is only supported up to Node.js 21`), so a box that "has Build Tools installed" still lands here.
**Cause:** the same synthesised `node-gyp rebuild` as the entry above. `package.json` already carries the fix — `"allowScripts": { "node-pty": true }`, which blocks every *other* dependency install script, `better-sqlite3`'s implicit gyp included — but that field is **npm 12+ only**; npm 10 and 11 ignore it silently. Node 24.15.0 bundles npm 11.12.1, so a stock nvm install of the `.nvmrc` Node hits the failure with the repo already configured to prevent it.
**Fix:** upgrade npm, then install normally. Do **not** install Visual Studio, and do not reach for `--ignore-scripts` locally.

```bash
npm install -g npm@12
npm install
```

The install then ends with `npm warn install-scripts 4 packages had install scripts blocked because they are not covered by allowScripts`, naming `better-sqlite3`, both `esbuild` copies and `protobufjs`. That warning is the fix working — leave all four blocked (`npm install-scripts ls` reviews them). Verified on Windows 10 / Node 24.15.0 / npm 12.0.2 on 2026-09-07: install, `npm run build`, and both native modules loading from their prebuilds.

**Why this beats `--ignore-scripts` locally.** `--ignore-scripts` skips the **root package's** lifecycle scripts too, so it has to be followed by `npx patch-package` by hand or the build fails on the `qrcode-terminal` octal escape (next entry). `allowScripts` is per-dependency instead: the root's `preinstall`, `postinstall` and `prepare` all still run, so `npm install` is one command again. CI keeps `--ignore-scripts` because the runners' npm major is not pinned and that flag works on every one of them.

**Don't trust a quiet install — prove the prebuilt binary loads:**

```bash
node -e "const D=require('better-sqlite3');new D(':memory:').exec('create table t(a)');console.log('ok')"
npm ls better-sqlite3   # the scanner's copy must read `deduped`
```

**Machine-wide consequence:** npm 12 blocks dependency install scripts by default in *every* project on the box, not just this one. Another project that genuinely needs one warns at install time and needs `npm install-scripts approve <pkg>`. Revert with `npm install -g npm@11.12.1` if that trade is wrong for you.

### `npm install -g @threadbase-sh/streamer` fails with `Cannot find module …\scripts\check-node-version.mjs` {#global-install-preinstall}

**When:** Installing the published CLI from npm at **1.85.0 or older**, on npm 10 or 11. The install dies partway and npm rolls it back:

```
npm error command failed
npm error command ... node scripts/check-node-version.mjs --warn && node scripts/check-native-abi.mjs --warn
npm error Error: Cannot find module '...\node_modules\@threadbase-sh\streamer\scripts\check-node-version.mjs'
npm error   code: 'MODULE_NOT_FOUND',
```

**Cause:** `package.json` declared `"files": ["dist"]` while also declaring a `preinstall` that runs two scripts out of `scripts/`, so the published tarball never carried them. npm 10 and 11 run a dependency's install scripts by default, hit the missing file, and abort. npm 12 escaped it only by blocking dependency install scripts by default — which is why this went unnoticed on a box that had upgraded. Introduced 2026-07-05 (#176) and present in every release up to 1.85.0.
**Fix:** upgrade to **1.86.1 or newer**, where `files` ships the two scripts (#814):

```bash
npm install -g @threadbase-sh/streamer@latest
```

This is unrelated to the `MODULE_NOT_FOUND` entry under "Windows-specific issues" about a PM2 crash-loop on a stale pre-rename package scope, which shares only the error code.

---

### A global npm install silently replaces a `deploy.sh` / `deploy.ps1` install's commands {#global-install-shim-collision}

**When:** Running `npm install -g @threadbase-sh/streamer` on a machine that already has a deploy-script install.
**Cause:** the published package's `bin` claims **both** `tb-streamer` and `threadbase-streamer` — the same two commands the deploy installs as shims onto `~/.threadbase/cli.js`. A global npm install wins, so those commands start resolving to the npm copy while the supervised service (launchd / systemd / Task Scheduler) keeps running the deployed release. Nothing errors; the two just drift, and `tb-streamer service …` may then address a different install than the one actually serving port 8766.

This is the same class as the documented Homebrew-vs-deploy collision, and it is not covered by that entry.

**Fix:** pick one install method per machine. To *test* a published tarball without disturbing a deploy install, install into a throwaway prefix instead of the real global root:

```bash
npm install -g @threadbase-sh/streamer@<version> --prefix /tmp/tb-probe
node /tmp/tb-probe/node_modules/@threadbase-sh/streamer/dist/cli.cjs --version
```

Confirm the real commands are untouched afterwards with `which tb-streamer` (POSIX) or `where tb-streamer` (Windows) — it should still point at the deploy shim, not a global `node_modules`.

### Installing with `--ignore-scripts` breaks the build or every PTY test

**When:** After `npm ci --ignore-scripts` (CI smoke job, or a hardened local install).
**Cause:** `--ignore-scripts` skips the **root package's** lifecycle scripts too, and two of ours are load-bearing:

| script | what it does | symptom when skipped |
|---|---|---|
| `prepare` | runs `patch-package` | `qrcode-terminal` keeps its legacy `\033` octal escapes → tsup build fails with *"Legacy octal escape sequences cannot be used in strict mode"* |
| `postinstall` | `chmod 0755` on node-pty's `spawn-helper` | `posix_spawnp failed` → every PTY test reports 0 output with no useful error |

**Fix:**

```bash
npm ci --ignore-scripts
npx patch-package
chmod +x node_modules/node-pty/prebuilds/*/spawn-helper   # POSIX only; Windows uses conpty
```

The remaining dependency scripts are safely skipped: `esbuild` resolves its binary from an optional platform package, and `protobufjs`'s postinstall only prints version warnings.

### `Could not locate the bindings file` from a native addon

**When:** A native module imports fine and then throws on first use.
**Cause:** Almost never an ABI mismatch, despite how it reads. `require()` of these packages only loads the JS entry point; the addon is not touched until you construct something. The path in the message is usually correct for the running Node — the file was simply never produced, because the install script that would have built or fetched it did not run.
**Fix:** `npm rebuild <package>`, or reinstall. Check `npm install-scripts ls` (npm 12+) to see whether the package's scripts are blocked.

---

### Deploy script hangs with no output

**When:** Running any deploy script on a machine where `browse_root` is not set.
**Cause:** The deploy script checks `~/.threadbase/server.yaml` for a `browse_root` key. If missing or the path doesn't exist, it prompts interactively. In non-TTY contexts the script hangs.
**Fix:** Pre-populate `server.yaml` before deploying:
```yaml
api_key: tb_…
browse_root: /path/to/your/projects
```

---

### `npm warn Unknown env config "global-ignore-file"` on every deploy step

**When:** `npm run deploy` (or `deploy:linux`) under npm 12, once for each of `npm run lint`, `npm test` and `npm run build`.
**Cause:** Two npms. npm 12 exports `npm_config_global_ignore_file` to every script it runs, and `npm run` puts `node_modules/.bin` first on `PATH` — where `semantic-release` (via `@semantic-release/npm`) installs its own npm 11. A plain `npm` inside the deploy script therefore resolved to npm 11, which does not know the key and warns. Harmless: npm 11 ignores the setting; nothing on the machine defines it.
**Fix:** `scripts/deploy.sh` and `scripts/deploy-linux.sh` wrap `npm` to run `node "$npm_execpath"` — the npm that launched the script — whenever `npm_execpath` is set. Run directly (not through `npm run`), they use `npm` from `PATH` as before. The `package.json` scripts that call `npm run build` from inside another `npm run` (`dev:verbose`, `prepublishOnly`, `test:smoke-isolated`) use the same `node "$npm_execpath" run build` form inline — all three already shell out to POSIX-only constructs (`mkdir -p`, `tee`, a `.sh` script) and the release workflow that runs `prepublishOnly` is `ubuntu-latest`, so none of them run on Windows.

---

### `deploy.ps1` reports "healthcheck failed" but the server actually started fine *(Windows)*

**When:** `scripts/deploy.ps1 deploy` (or `deploy:windows`/`deploy:windows:force`) ends with `ERROR healthcheck failed after 15s (http://localhost:8766/healthz): no response: The request was canceled due to the configured HttpClient.Timeout of 2 seconds elapsing`, but a manual `Invoke-RestMethod http://localhost:8766/healthz` immediately after returns `{ ok: true }`, and `~/.threadbase/logs/stdout.log` shows `server.listening` and a real `200` on `/healthz` at essentially the same timestamp the script gave up.
**Cause:** The script's healthcheck probe uses a 2-second-per-attempt `HttpClient.Timeout`. On a slower boot (DB migrations, a large session-registry rehydration, etc.) the server can finish starting in a window that lands *between* two probe attempts, so the specific attempt that would have succeeded times out first. This is a false negative, not an actual deploy failure — the release was already activated and the scheduled task restarted before the healthcheck ran.
**Fix:** Don't take the reported failure at face value. Check directly:
```powershell
Invoke-RestMethod -Uri "http://localhost:8766/healthz" -TimeoutSec 5 | ConvertTo-Json
Get-ScheduledTaskInfo -TaskName 'Threadbase'   # LastTaskResult 0 means the task itself launched cleanly
```
If both come back healthy, the deploy succeeded despite the reported error. Re-run `npm run deploy:windows:status` for a fuller picture, and only treat it as a real failure if the manual healthcheck also fails or `~/.threadbase/logs/stderr.log` shows a startup exception.

---

## Windows-specific issues

Setting up a Windows machine for the first time? [docs/guides/windows-setup.md](guides/windows-setup.md) walks the setup order (Node version → `npm install` → stale `node_modules` → worktree gotchas → deploying) and links back into the entries below.

### `deploy.ps1` crashes with `fatal: not a git repository: (NULL)` / `You cannot call a method on a null-valued expression` *(Windows)*

**When:** Running `pwsh scripts/deploy.ps1 deploy` (with or without `-Force`, before the fix below) against a checkout whose `.git` file points at a worktree gitdir that doesn't exist on this machine — e.g. a directory copied or synced from another machine's `git worktree`, where `.git` still reads `gitdir: /Users/<name>/.../worktrees/<name>` (a macOS/Linux path) or an equivalent path from a different Windows user profile. `git rev-parse --abbrev-ref HEAD` (in `Invoke-PredeployCheck`) or `git rev-parse --short HEAD` (in the release-stamping step) prints `fatal: not a git repository: (NULL)` to stderr and nothing to stdout; PowerShell then calls `.Trim()` on the `$null` result and dies with an unrelated-looking `You cannot call a method on a null-valued expression`.
**Cause:** `git worktree add` records the *absolute path* to the gitdir inside `.git` at creation time. Copying or syncing the worktree directory to another machine (or another path on the same machine) does not update that path, so every `git` command run inside it fails immediately — this predates and is unrelated to whatever `-Force` was supposed to bypass. Both `Invoke-PredeployCheck` (branch/dirty check) and the release-SHA lookup in `Invoke-Deploy` called `git` unconditionally with no fallback.
**Fix (real):** re-point the worktree or re-clone. From the *actual* repo (the one with a working `.git` directory, not a `.git` file), either fix the recorded path (`git worktree repair <path-to-broken-worktree>` if the original gitdir still exists) or drop the stale entry (`git worktree remove --force <path>` / `git worktree prune`) and create a fresh one with `git worktree add`.
**Fix (workaround, already applied):** `scripts/deploy.ps1`'s `Invoke-PredeployCheck` and the release-SHA lookup now check `$LASTEXITCODE` after each `git` call. If git is unusable, `-Force` proceeds with a warning and falls back to a `nogit-<UTC-timestamp>` release tag (e.g. `cli.nogit-20260820001751.cjs`) instead of a commit SHA; without `-Force` it fails fast with a clear message instead of the null-reference crash. This does not fix the underlying broken worktree — it only lets an otherwise-working checkout deploy despite it. See [docs/guides/windows-setup.md](guides/windows-setup.md#broken-git-worktree-link) for how this arises and how to actually fix the link.

---

### Windows deploy completes but the server crashes on every start with a stale `better-sqlite3` binary (silent even though `npm install`/`deploy.ps1` reported success)

**When:** `deploy.ps1` runs to completion (or even reports a healthy deploy once), then a later deploy — after a Node version change, a `node_modules` reinstall, or switching between a compiled-from-source and a prebuilt `better-sqlite3` — leaves the server crashing on every start, or `cache.warmup_failed` / `Could not locate the bindings file` / `NODE_MODULE_VERSION` mismatch errors, even though the deploy script itself printed no error.
**Cause:** the deploy step that copies `better-sqlite3` (and `bindings`, `file-uri-to-path`) from the repo's `node_modules` into `~/.threadbase/node_modules` used `Copy-Item -Recurse` straight into an existing destination directory. `Copy-Item -Recurse` **merges** into an existing directory rather than replacing it — so a previously-copied `build/Release/*.node` compiled for an old Node ABI (or a stale `prebuilds/` tree) survives alongside the newly-copied files and can still be the one Node resolves and loads. The equivalent copy step for the `migrations`/`runtime-migrations`/`pg-migrations` trees already wiped the destination first for the same reason; the `better-sqlite3` copy loop didn't.
**Fix (applied):** `scripts/deploy.ps1`'s `better-sqlite3` copy loop now does `Remove-Item -Recurse -Force` on the destination before `Copy-Item -Recurse`, matching the migrations copy. If you hit this on a checkout that predates the fix, delete `~/.threadbase/node_modules/better-sqlite3` (and `bindings`, `file-uri-to-path`) by hand and redeploy.
**A `Remove-Item`-before-copy fix needs the old process stopped first:** Windows locks a loaded native addon (`*.node`) against deletion/overwrite by the process that `dlopen`'d it, so wiping the destination while the previous server is still running fails with `Access to the path '...\better-sqlite3\prebuilds\...' is denied` — the exact opposite problem from the stale-binary bug above, but caused by the fix for it. `deploy.ps1` now stops the scheduled task and kills any stale port-8766 listener (`Invoke-StopServiceForCopy`) *before* the native-module copy step, not just afterward in `Invoke-Kickstart`. If you see this `Access ... is denied` error on a checkout that predates this second fix, stop the running instance by hand (`Stop-ScheduledTask -TaskName Threadbase` + kill whatever still holds port 8766) before redeploying.
**Related:** this is a different failure mode from the *nested* `@threadbase-sh/scanner` `better-sqlite3` binding never being built in the first place — see [that entry](#nested-threadbase-shscanner-better-sqlite3-binding-never-built-windows-dev-checkouts) below. That one is "the binding was never compiled"; this one is "an old binding was compiled once and never got replaced."

---

### Service starts but immediately exits (no error visible)

**When:** Task Scheduler task starts and exits with no log output.
**Cause:** Task Scheduler has no native stdout/stderr redirection, and the task action runs `wscript.exe` → `launch.vbs` with window mode `0`, so a `launch.cmd` without redirection sends every line to a hidden console nothing captures. Every `launch.cmd` generated before the logging fix is in that state.
**Fix:** Re-run `pwsh scripts/deploy.ps1` — `Repair-LaunchCmd` detects a `launch.cmd` with no `>>` and rewrites it. The redirection has to live inside the command string; cmd's `>>` in `launch.cmd` is the only place it fits:
```powershell
"`"$nodeBin`" `"$activeFile`" serve --port $port --verbose --prod >> `"$outLog`" 2>> `"$errLog`""
```
Then read `~/.threadbase/logs/stderr.log` (or run `tb-streamer service logs --errors-only`) to diagnose the actual failure.

---

### Newly set env vars not picked up by the scheduled task

**When:** DB connection string was set with `SetEnvironmentVariable` but the task still fails to connect.
**Cause:** `[Environment]::SetEnvironmentVariable(..., 'User')` writes to the registry but does **not** update the live session environment. `Start-ScheduledTask` launched from the same terminal will not see the new var — the session's environment block is frozen at logon.
**Fix:** Read back from the registry and inline the value directly into `$psArg`:
```powershell
$dbUrl  = [Environment]::GetEnvironmentVariable('THREADBASE_DATABASE_URL', 'User')
$instId = [Environment]::GetEnvironmentVariable('THREADBASE_INSTANCE_ID', 'User')
$psArg  = "… `$env:THREADBASE_DATABASE_URL='$dbUrl'; `$env:THREADBASE_INSTANCE_ID='$instId'; & '$nodePath' '$cliPath' …"
```

---

### `EACCES` on port 5432 (not `ECONNREFUSED`)

**When:** `~/.threadbase/logs/stderr.log` (via `tb-streamer service logs --errors-only`) shows `EACCES` on port 5432.
**Cause:** The env var `THREADBASE_DATABASE_URL` is missing from the task action. The server starts on port 8766 but crashes when the DB client tries to parse an undefined connection string.
**Diagnosis:** First confirm TCP reachability: `Test-NetConnection -ComputerName <host> -Port 5432`. If that succeeds, the problem is the missing env var, not a firewall rule.
**Fix:** See "Newly set env vars not picked up by the scheduled task" above.

---

### New task fails to bind port 8766

**When:** `Get-ScheduledTaskInfo` shows the task ran but the server is unreachable.
**Cause:** A leftover node process (old streamer version, prior deploy, dev server) is already bound to port 8766. The new task starts and exits silently.
**Fix:** Before starting the task, kill any process on that port:
```powershell
$pid8766 = (netstat -ano | Select-String ':8766\s').ToString().Trim() -split '\s+' | Select-Object -Last 1
if ($pid8766 -match '^\d+$') { Stop-Process -Id $pid8766 -Force -ErrorAction SilentlyContinue }
```

---

### Blank PowerShell window flashes briefly during Claude Code sessions *(Windows only)*

**When:** A blank Windows Terminal tab or window labelled "PowerShell" appears and disappears while Claude Code is running. Hovering the tab shows only the generic name "PowerShell" with no custom title.
**Cause:** When Claude Code executes its `PowerShell` tool, it spawns a `pwsh` process on the system. Windows Terminal detects the new shell process and briefly surfaces it as a tab before the process exits. The window is blank because the process runs non-interactively and produces no interactive output.
**Fix:** None required — it is harmless and can be safely closed. The command Claude Code was running has already completed (or will complete) regardless of whether you close the window.

---

### ConPTY crash during session start — no JavaScript logs appear *(Windows only)*

**When:** `POST /api/sessions/start` crashes the server process silently. No log lines appear even when logging is placed at the very first line of `handleRequest` (before CORS headers, before auth). The process exits with no output.
**Cause:** The crash happens inside the native ConPTY C++ layer before any JavaScript runs. This can occur when the PTY is spawned with an invalid executable path or environment. In testing, this manifested when CF-proxied requests triggered session starts under conditions the SYSTEM service's environment didn't support.
**Diagnosis:** If zero JS log output appears for a request (not even the first line of `handleRequest`), the crash is native, not JS. Check that `resolveClaudeExe()` resolves to a valid path in the Task Scheduler environment (PATH is stripped vs. interactive sessions).
**Fix:** Verify `where.exe claude` succeeds in a non-interactive context, or add fallback candidates to `resolveClaudeExe()` in `src/pty-manager.ts`.

---

### `git submodule update --init` fails with `Permission denied (publickey)`

**When:** Fresh Windows clone without SSH keys configured.
**Cause:** Submodule URLs are SSH (`git@github.com:…`); no SSH key is present.
**Fix (one-time):**
```powershell
git config --global url."https://github.com/".insteadOf "git@github.com:"
```

---

### `npm install --ignore-scripts` recovery still fails the build (`qrcode-terminal` legacy octal escape)

**When:** Recovering from a broken `node_modules` with `npm install --ignore-scripts` (e.g. because `npm ci`'s native rebuild of a nested `better-sqlite3` fails without Visual Studio Build Tools), then running `npm run build`.
**Cause:** `--ignore-scripts` also skips the `prepare` script, which runs `patch-package`. The unpatched `qrcode-terminal` package contains legacy octal escape sequences (`"\033[40m"`) that `tsup`'s `esbuild` rejects under `"strict": true`, failing the CLI build with `Legacy octal escape sequences cannot be used in strict mode`. This is easy to misdiagnose as a `node-pty` problem, since the `postinstall` script (also skipped) is the one that's documented as fixing native-module permissions — but on Windows `postinstall`'s chmod target (`prebuilds/*/spawn-helper`) doesn't exist at all (Windows ships `conpty.node`/`pty.node`, not `spawn-helper`), so skipping `postinstall` is a genuine no-op there. `prepare`/`patch-package` is the script that actually matters.
**Fix:** After `npm install --ignore-scripts`, run `npx patch-package` before building.

---

### `EPERM` cleanup errors during `npm ci`/`npm install` in a dev checkout

**When:** `npm ci` or `npm install` fails partway through with `EPERM: operation not permitted, rmdir '...\node_modules\...'`, and can leave `node_modules` gutted (only `.bin/` remaining) rather than restored.
**Cause:** The Threadbase menubar Electron app (`vendor/menubar`), when running against this checkout (e.g. launched by the `deploy-menubar` skill), holds file handles inside `node_modules` for the lifetime of its process. Any concurrent `npm install`/`npm ci` in the same checkout can lose the race against Electron's own file locking.
**Fix:** Close the menubar tray app (or kill its `electron.exe` processes — they run from `vendor/menubar/node_modules/electron/dist/electron.exe`) before running `npm ci`/`npm install` in a dev checkout. Re-run the install afterward.

---

### Path prefix checks fail silently on Windows

**When:** Browse or file-watch endpoints return unexpected results on Windows.
**Cause:** `path.resolve()` returns backslash-separated paths on Windows. Using `"/"` as a separator in `startsWith` guards will never match.
**Fix:** Always use `path.sep` (not `"/"`) for path prefix comparisons. See `src/browse.ts`.

---

### `ensure-demo-project-dirs` test fails on Windows (`expected [...] to deeply equal []`)

**When:** `__tests__/ensure-demo-project-dirs.test.ts > ensureDemoProjectDirs > creates every unique absolute cwd and skips junk lines` fails on Windows with an empty array where paths were expected.
**Cause:** `src/docker/ensureDemoProjectDirs.ts` is entrypoint-only code for seeding demo project directories **inside the Docker container** (see `docker/entrypoint.sh`) — it's never imported or called from anywhere in `src/` on the Node process itself. It deliberately filters `cwd` values to ones starting with `"/"` (`obj.cwd.startsWith("/")`) because real demo seed JSONLs only ever reference POSIX container paths like `/home/demo/projects/...`. The test's own fixture writes Windows temp-dir paths (`C:\Users\...`) as the `cwd` values, which correctly get filtered out by that same POSIX-only check when the test runs on Windows.
**Fix:** Nothing to fix — this is inert code on Windows (only exercised inside a Linux container) failing a test whose fixture happens to be platform-specific. Don't "fix" the `startsWith("/")` check to also accept backslash paths; that would defeat its purpose of only matching genuine container-style demo paths.

---

### Timestamp mismatches in tests on Windows

**When:** Reconcile or session tests fail on Windows but pass on macOS/Linux.
**Cause:** `fs.stat().birthtimeMs` reflects the real Windows creation time and is unaffected by `fs.utimes()`. Tests that call `utimes` to manipulate timestamps and then read `birthtimeMs` will not see the change.
**Fix:** Use `mtimeMs` for any timestamp that needs to survive cross-platform test assertions. See `src/reconcile.ts`.

---

### `writes with 0600 permissions` test fails on Windows

**When:** `__tests__/auth-claude-flags.test.ts > claude_flags persistence > writes with 0600 permissions` (or any similar test asserting an exact POSIX mode bit) fails on Windows but passes on macOS/Linux.
**Cause:** Windows' filesystem ACL model doesn't map onto POSIX permission bits (`0600`, `chmod`, etc.) the way `fs.chmod`/`fs.stat().mode` assume. A file written with intent to be `0600` on POSIX simply doesn't read back that way on NTFS.
**Fix:** Nothing to fix in the streamer — this is a platform limitation, not a regression. Treat this failure as expected/pre-existing on a Windows dev box and don't chase it; if it needs to be asserted cross-platform, the test itself would need a Windows-specific branch (not yet written).

---

### `pty-host-survival`/`pty-host-windows` tests fail with `EADDRINUSE` on a named pipe

**When:** `__tests__/pty-host-survival.test.ts` and/or `__tests__/pty-host-windows.test.ts` fail with `Error: listen EADDRINUSE: address already in use \\.\pipe\threadbase-pty-host-*`, or with unrelated-looking timing assertions in the same files.
**Cause:** These tests bind to a real named pipe (Windows' analogue of a Unix socket) to simulate the `ptyHost` feature's detached-host protocol. If a prior test run's host process didn't clean up its pipe, or (more commonly) a real `ptyHost`-mode streamer is already running on the same machine, the pipe name collides and the bind fails.
**Fix:** No streamer code fix needed if there's no genuinely live host holding the pipe — re-run the test file in isolation (`npx vitest run __tests__/pty-host-survival.test.ts`) to rule out cross-test-file interference first. If it still fails in isolation, check for a stray `node.exe` from a previous interrupted test run or a real `ptyHost`-enabled streamer instance and stop it before re-running.

---

## Browser clients (Expo web)

### The web app says "Could not reach that server" though the streamer and tunnel are up

**When:** pairing from https://app.threadbase.sh (or any browser build) fails on the first connection test; the same server pairs fine from the phone app.

**Cause:** browser CORS is off by default, so the preflight `OPTIONS` request gets a `403` and the browser cancels the real request.
The app reports that as unreachable.
A plain `GET /healthz` still returns `401`, which is why the tunnel looks healthy.

**Fix:** allow the web app's origin: run `bash scripts/allow-web-app.sh` (or add `browser_cors: https://app.threadbase.sh` to `~/.threadbase/server.yaml`) and restart the streamer.
Steps, rules and a check command: [guides/web-app-access.md](guides/web-app-access.md).

### The web app pairs, then fails with `TypeError: Failed to fetch`

**When:** tb-mobile running in a browser (`npx expo start --web`, or a hosted static export) against a streamer with `browser_cors:` set.
The connection test succeeds, then the session or conversation list fails with `Failed to reach https://…/api/conversations?…: TypeError: Failed to fetch`.

**Cause:** the preflight answered, but without a header the request carries.
The browser then cancels the real request and reports a network failure, so the streamer logs nothing for it.
tb-mobile adds `X-Client-Id` to every REST call; streamers that predate it being in `Access-Control-Allow-Headers` fail every list call from a browser.
Two other causes produce the same message: the page's origin is not in `browser_cors:`, or the page is `https://` and the server URL is `http://` (mixed content).

**Diagnose:** replay the preflight the browser sends and read the allow-list:
```bash
curl -si -X OPTIONS https://tb.example.com/api/conversations \
  -H 'Origin: https://app.example.com' \
  -H 'Access-Control-Request-Method: GET' \
  -H 'Access-Control-Request-Headers: authorization,content-type,x-client-id' \
  | grep -i '^access-control-allow'
```
A missing `access-control-allow-origin` means the origin is not allowed (check the value is unquoted in `server.yaml`); an `access-control-allow-headers` without `X-Client-Id` means the streamer needs upgrading.

### The web app loads data but shows the server as disconnected

**When:** same setup; lists render over REST, but the server dot is red and the banner reads "Disconnected from <server>. Showing cached sessions."

**Cause:** the WebSocket upgrade fails while REST succeeds.
Browsers always send `Origin` on an upgrade, `@hono/node-ws` runs the upgrade through the middleware stack with no Node response object, and a streamer whose CORS middleware wrote to that missing object answered every allowed-origin upgrade with `500`.
The native app sends no `Origin`, so it never hit this.

**Diagnose:** the streamer log shows `[req] GET /ws → 500` with a browser user agent.
Reproduce without a browser:
```bash
curl -si --http1.1 http://localhost:8766/ws?key=<api_key> \
  -H 'Origin: https://app.example.com' -H 'Connection: Upgrade' -H 'Upgrade: websocket' \
  -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' | head -1
```
`101 Switching Protocols` is healthy; `500` means the streamer needs upgrading.

### The web app refuses encrypted pairing, or its sealed socket never opens

**When:** tb-mobile in a browser against a streamer with E2EE enabled.

**Cause:** a browser cannot send `X-TB-Ticket`, so it presents the WebSocket ticket as a `tb-ticket.<ticket>` subprotocol beside `threadbase-e2ee-v1`.
A streamer that predates this ignores the offer and either refuses the upgrade or selects no protocol, which the browser treats as a failed connection.
The web client checks `GET /api/info` for `e2ee.wsTicketSubprotocol: true` first and refuses encrypted pairing without it — it never falls back to plaintext.
A live streamer that *does* accept the ticket logs `[e2ee.upgrade] encrypted websocket` on the sealed 101. If that line is missing while REST is sealed, the upgrade did not take the ticket path.

**Diagnose:**
```bash
curl -s -H 'Authorization: Bearer <api_key>' http://localhost:8766/api/info | jq .e2ee.wsTicketSubprotocol
```
`true` is healthy; `null` means the streamer needs upgrading.
A sealed REST call that fails with `the server answered a sealed request without a sealed response` from a browser means `X-TB-E2EE` is not in `Access-Control-Expose-Headers` — also fixed by upgrading.

---

## Cloudflare Tunnel / Access

### External requests to `/healthz` (or any endpoint) are refused

**When:** Testing the public URL from a browser, `curl`, or `Test-NetConnection`.

**Two different refusals, and telling them apart is the whole diagnosis:**

| Response | Who refused | What it means |
|---|---|---|
| `401` with a JSON body | the **streamer** | the request reached the origin; it wants the API key |
| `302` with `location: …/cdn-cgi/access/login/…` | **Cloudflare Access** | the request never reached the origin |

**A Bearer token fixes only the first.** Access does not read `Authorization` — that header is the streamer's credential, not the edge's — so adding it to a request the edge is blocking changes nothing. Measured 2026-09-02 on `tb-secured.example.com`: with an interactive Access application in front, `/healthz` (which needs no credential at all) answered `302` to a login page; with the application removed, the same URL answered `200`.

For an origin-authenticated request that Access is *not* blocking:
```powershell
Invoke-RestMethod -Uri https://tb.example.com/api/info -Headers @{Authorization="Bearer <api_key>"}
```

Deploy-script healthchecks hit `http://localhost:8766/healthz` directly and are unaffected by either refusal.

---

### A paired device shows as `pending` and never becomes active

**When:** `GET /api/devices` or `tb-streamer devices list` shows a device with `pending: true` (listed as `pending`, last seen `never`).

**Cause:** The row is registered but has never made an authenticated request.
Usually the phone just paired and has not connected yet.
If the last pairing message never reached the phone, the row exists on the streamer and the phone does not know about it.

**Fix:** Nothing expires a pending device, so it stays listed until you act.
If the phone is in use and still pending, check that it is connecting to this streamer.
If it is a pairing that did not complete, revoke it with `tb-streamer devices revoke <deviceId>` and pair again.

---

### Paired devices cannot pair or connect through a hostname protected by Access

**When:** A phone pairs fine over the LAN but fails against the tunnel hostname, reporting *"This server offered an encrypted pairing and then did not finish it."* The streamer log shows **no** `POST /api/pair/exchange` at all.

**Cause:** A sealed request deliberately carries no `Authorization` header, and an interactive Cloudflare Access application refuses credential-less requests at the edge, before the tunnel. The device receives an HTML login redirect where Noise message 2 belongs, and correctly fails the pairing closed rather than continuing in plaintext. Nothing in the device's message names the gate, so the operator regenerates pairing codes forever.

Measured on hardware, 2026-09-02, same hostname and same device:

- Access application present → pairing fails closed, `POST /api/e2ee/open` never arrives.
- A `Bypass` policy added → the phone paired and ran sealed WebSocket + REST traffic through the same tunnel with every request `200`.

**Fix, in order of preference:**

1. **Remove Access from the hostname devices use.** The streamer is all `/api` with no separate human-facing UI, so a gate over it gates the app itself.
2. **Bypass the device paths** on that application (Action `Bypass`). Functionally the same as (1) for this server.
3. A **service token** is the shape Cloudflare intends — but **tb-mobile cannot present one today**: there is no `CF-Access-Client-*` support anywhere in the client. Until that changes, this is not a remedy a user can apply.

Never "fix" it by putting `Authorization` back on sealed requests. That reintroduces exactly the credential the envelope exists to remove.

**The streamer warns about this by itself**, at boot, when `e2ee` is on and a public URL is set — `event: "access.gate_detected"`, console and JSON log, naming the gate host. See [feature flags → `accessProbe`](guides/feature-flags.md). If you are reading this because you saw that warning, the fix list above is what it is pointing at.

---

### Tunnel returns `502` despite local server being healthy *(Windows only)*

**When:** `https://tb.example.com` returns `error code: 502` but `http://localhost:8766/healthz` returns OK. The `cloudflared` service shows as Running and `cloudflared tunnel info` shows an active connector.
**Cause:** The `cloudflared` Windows service runs as LocalSystem and reads from `C:\Windows\system32\config\systemprofile\.cloudflared\config.yml` — a separate file from `~/.cloudflared/config-system.yml`. When new ingress hostnames are added to the user config they are **not** automatically applied to the SYSTEM copy. Cloudflare returns 502 for any hostname with no matching ingress rule.
**Diagnosis:** If the local server is healthy, the tunnel is connected, and `cloudflared tunnel route dns` confirms the hostname points to the right tunnel, the SYSTEM config is almost certainly stale.
**Fix (requires admin):**
```powershell
# Run as Administrator
Copy-Item "$env:USERPROFILE\.cloudflared\config-system.yml" `
  "C:\Windows\system32\config\systemprofile\.cloudflared\config.yml" -Force
Restart-Service cloudflared
```

---

### `Restart-Service cloudflared` silently does nothing without admin *(Windows only)*

**When:** Running `Restart-Service cloudflared` from a non-elevated terminal returns no error and reports the service as "Running", but the tunnel still misbehaves and no new events appear in the Windows event log.
**Cause:** The cloudflared service runs as LocalSystem. Restarting a system service requires elevation. PowerShell silently ignores the restart rather than throwing an access-denied error.
**Fix:** Open a PowerShell window as Administrator before running `Restart-Service cloudflared`. Confirm the restart happened by checking `Get-WinEvent -ProviderName cloudflared -MaxEvents 3` for a new "service starting" event.

---

### Adding a second user-context cloudflared connector doesn't help *(Windows: SYSTEM vs user; all platforms: Cloudflare routing)*

**When:** You start a second `cloudflared tunnel run` process with a correct config as a workaround, but tunnel requests still 100% fail.
**Cause:** Cloudflare routes all traffic to the longest-running (SYSTEM service) connector. User-context connectors registered later receive zero requests regardless of how many connections they hold. `cloudflared tunnel cleanup` removes all connectors simultaneously — the SYSTEM service reconnects in ~1 second and grabs all traffic again before the user connector can re-establish.
**Fix:** Fix the SYSTEM config and restart the service (see above). There is no user-space workaround.

---

### Tunnel routes to wrong port after config change

**When:** `cloudflared` service is running but traffic goes to the old port.
**Cause:** Two config files exist and must be kept in sync:
- `~/.cloudflared/config.yml` — used when running `cloudflared` manually
- `~/.cloudflared/config-system.yml` — used by the Windows service (SYSTEM account); this is the one that matters

**Fix:** Edit **both** files, then restart the service as admin: `Restart-Service cloudflared`.

---

### QR code embeds `localhost` instead of the public URL

**When:** Pairing QR on mobile shows `localhost:8766` instead of the tunnel hostname.
**Cause:** `public_url` is not set in `~/.threadbase/server.yaml`.
**Fix:**
```yaml
public_url: https://tb.example.com
```
Restart the streamer to pick it up.

---

## Mobile app error messages

### "Claude finished — tap to read the reply" arrives a second after sending a message {#finished-push-at-submit}

**When:** A "[Claude/Codex/Cursor] finished" push arrives one to two seconds after the user sends a message, while the agent has only started working (#962).
**Cause:** The push fires on the session's `running → waiting_input` edge, and every runner used to take that edge on a guess. Claude's `❯` input box stays painted all turn, and the OSC 9;4 progress signal meant to hold the turn open is never emitted into the streamer's PTY (Claude Code 2.1.280), so the marker settled each turn 50–330 ms after the submit. Codex 0.156.1 dropped Working/Ready from its status bar, and Cursor never had a detector, so both settled through `submit-stale` at 2 s.
**Fix:** Each runner now reads the provider's own turn signal (Claude's title glyph, Codex's title spinner, Cursor's `ctrl+c to stop` hint) and marks the end `statusSource: "turn-signal"`, the only source `WaitingInputNotifier` pushes on. To check a live case, grep the log for `push.turn_decision`: `skip_unconfirmed_end` with a small `turnAgeMs` is a guessed end that was correctly kept quiet, and a `push_turn_done` with `turnAgeMs` near the submit means a provider's signal has changed — recapture it into `__tests__/fixtures/turn-signals/`.

---

### Cursor session startup launches Grok instead of Cursor {#cursor-agent-command-collision}

**When:** Starting a Cursor session repeatedly returns HTTP 502 from `/api/sessions/start`, and the process exits before becoming ready.
In the observed incident, mobile displayed `E2EE: the server answered a sealed request without a sealed response`.
The executable collision below explains the startup failure; where the response lost its encryption marker was not verified.

**Cause:** `resolveCursorExe()` used to look for `agent` before `cursor-agent`.
The installed Homebrew `grok-build` 1.0.41 cask declared both `grok` and `agent` as links to the Grok executable.
Cursor also installs `agent` and `cursor-agent` under `~/.local/bin`.
When the streamer's service PATH finds `/opt/homebrew/bin/agent` first, the Cursor runner launches Grok with Cursor's `--workspace` and `--trust` arguments.
Grok rejects `--workspace` and exits with code 2.
Homebrew follows the command names declared by the cask; it does not automatically invent the `agent` alias or overwrite Cursor's separate link.

**Diagnosis:** Inspect the links and executable versions:

```sh
ls -l /opt/homebrew/bin/agent /opt/homebrew/bin/grok "$HOME/.local/bin/agent" "$HOME/.local/bin/cursor-agent"
/opt/homebrew/bin/agent --version
"$HOME/.local/bin/cursor-agent" --version
```

Check the production service's PATH, not only the interactive shell's PATH.
A shell that finds Cursor can coexist with a launchd service that finds Grok.
The local reproduction was Grok rejecting `--workspace`, while launching the actual Cursor executable with the same arguments reached its prompt.

**Fix:** Discovery now tries `cursor-agent` before `agent`.
To pin one binary, set an absolute path in `server.yaml` and restart the streamer:

```yaml
cursor_executable: /absolute/path/to/cursor-agent
```

`claude_executable`, `codex_executable`, `grok_build_executable` and `muse_executable` are the same knob for the other providers.

A PATH `grok` that is `@vibe-kit/grok-cli` (Node, `--version` like `1.0.1`) is **not** Grok Build.
Discovery skips shebang Node scripts and `grok-cli/dist` paths so an explicit `provider: "grok-build"` start does not spawn that CLI with Grok Build flags.
Install or pin the native Grok Build binary (`grok 2.x … [unified]`).
A missing key keeps automatic discovery.
A relative path, a missing file, a non-executable file, or a path with arguments fails that provider with 503 `PROVIDER_EXECUTABLE_INVALID` and does not fall back to another binary.
The value is the executable only.
Resolution is cached for the process lifetime.
With the pty host enabled, a streamer restart refreshes that cache when the streamer subscribes; sessions already running keep their process.
See [production service lifecycle](guides/prod-dev-lifecycle.md) for restart commands.

**Workaround on a build that still resolves `agent` first:** Configure the service PATH so Cursor's `~/.local/bin` directory precedes Homebrew's `bin` directory, preserving the service's existing Node and Homebrew paths, then restart the streamer.
Use the expanded absolute home path in a launchd plist; `~` and `$HOME` are not shell-expanded there.

---

### A Cursor session ignores every prompt, though `/input` answers `{"ok":true}` {#cursor-prompt-dropped}

**When:** A Cursor session settles `waiting_input`, but each prompt is followed 2 s later by `cursor.ready submit-stale`. `/output` holds only the boot screen, and the prompt is never echoed. Claude and Codex sessions on the same streamer work.
**Cause:** Three input-timing faults in `cursor-pty-runner.ts`, all reproduced against Cursor Agent 2026.09.23 with standalone node-pty scripts:
- The runner wrote Ctrl+U and the prompt as one write (`"\x15" + text`). Cursor discards a whole read that starts with Ctrl+U, so nothing reached the compose box, with or without a 500 ms wait before `\r`. This is the fault behind the symptom above.
- A `\r` sent before Cursor echoes the text (about 90 ms) still runs the turn, but it leaves the prompt in the compose box. The `ctrl+c to stop` busy hint then never shows, so the turn cannot end on its turn signal, and the next prompt would be appended to the leftover text.
- Cursor paints nothing for 8–11 s after spawn, and the 8 s boot fallback used to fire before that. Queued input then went into a tty still in cooked mode, which echoed it and swallowed the `\r`, so the prompt sat in the compose box unsent.

**Fix:** Ctrl+U now goes in its own write, followed 16 ms later by the text. The `\r` waits for Cursor's echo repaint and then quiet, capped at 500 ms. Queued prompts go out one at a time. Boot waits for Cursor to enable bracketed paste (`\x1b[?2004h`, painted with the compose box on fresh and `--resume` starts), with a 60 s backstop. `__tests__/fixtures/turn-signals/cursor-2026.09.23-fast-submit.json` is the raw capture of an early `\r`, pinned in `__tests__/cursor-pty-runner.test.ts`.

---

### A Codex session sits on "Needs you" with the prompt unsent in its compose box {#codex-enter-swallowed}

**When:** A Codex session shows `waiting_input` (mobile: "Needs you", no loader, 0 messages) and the terminal's last line is `› <your prompt>`. The log has `codex.input.submit … waitedMs=16` and then `codex.submit_stale` 2 s later. One more Enter from `POST /api/sessions/:id/input` with `{"keys":"\r"}` submits it and Codex answers normally.
**Cause:** Codex reads text and an Enter that arrive close together as one paste, and inserts that Enter as a newline instead of submitting. The compose box then holds the prompt and the cursor sits on a second line under it. Measured on codex-cli 0.168.0 through the API: an Enter written 0–5 ms after the text was lost 8 of 8 times, and 16 ms or more submitted every time on a fresh session. A long-lived session still lost the Enter at 16 ms twice, which was not reproduced, so the delay alone is not a guarantee.
**Fix:** `writeSubmit` waits 100 ms (`CODEX_SUBMIT_DELAY_MS`) before the `\r`. If the 2 s stale watch still finds the submitted prompt in the compose box (`codexComposeHoldsText`: the last `›` line starts with it), `retrySwallowedEnter` writes one more `\r`, up to `CODEX_SUBMIT_MAX_RETRIES` (3) times per submit, one stale window apart, on both the timer and the chunk-driven stale path; each is logged as `codex.submit_retry` with its `attempt`. A key press (`sendKeys`) never gets the retry, so a draft typed by hand is not submitted. An Enter still absorbed after the last retry ends in `submit-stale`. A 15 KB prompt on 2026-12-15 once stayed in compose through the first retry with Codex painting nothing at all, which is why one retry is not enough; it did not reproduce in four later sessions.
**A prompt taller than the screen (14 KB from the phone, 2026-12-04):** `/input` answered 200, the log shows `codex.input_write` with `byteLen: 14054`, the `\r` 102 ms later, and `codex.submit_stale` 2 s after that, with no `codex.submit_retry` line. The retry never fired because the PTY screen is 40 rows (`PTY_ROWS`) and the compose box was far taller: its first line had scrolled off, so the last `›` row showed a line from the middle of the prompt, and `codexComposeHoldsText` only compared that row with the prompt's first line. It now also matches any line of 12 or more characters (shorter lines are too weak a probe), so the retry runs. A streamer older than that fix still leaves such a prompt unsent. To recover, send any short input (`{"input":"go"}`): it is appended to the unsent text and its Enter submits the whole prompt. `POST /api/sessions/:id/raw-key` with `{"action":"enter"}` is refused with 409 `raw_key_stale` here, since it only passes while a prompt card is open.
**Not this bug:** A session that is `waiting_input` before Codex has booted is the silent-boot case, where the prompt is typed before the TUI is in raw mode.

---

### Every new Codex session exits after about 30 seconds {#codex-daemon-socket}

**When:** Each Codex start from a client sits for about 30 s and then ends. The log has `pty_host.spawn`, `codex.ready` with `reason: "fallback:timeout"` and `hasReady: false` (the Ready bar never painted), then `pty_host.session_exit` with `cause: "process-exit"` and a `ranMs` near 30 900. Claude sessions on the same streamer are fine. Running `codex` in any terminal fails the same way, so the streamer is not involved: after the same wait it prints `Error: app server did not become ready on ~/.codex/app-server-control/app-server-control.sock`.
**Cause:** Codex 0.180 talks to one shared background app-server (the managed daemon). Its control socket lives under the system temp directory, and `~/.codex/app-server-control/app-server-control.sock` is only a symlink to it. When the socket file is removed while the daemon keeps running, the symlink dangles, and the daemon is never restarted because its process is healthy. `ls -l ~/.codex/app-server-control/` shows the link, and `ls` on its target reports `No such file or directory`. The daemon's own `~/.codex/app-server-daemon/daemon.stderr.log` ends in `failed to connect to …/app-server-control.sock: No such file or directory`. What deleted the socket is not established: on 2027-01-01 the daemon had been up five days and the temp directory's mtime was Dec 31. A temp-directory cleanup is the suspect, not a confirmed cause.
**Not the hooks:** Editing `~/.codex/hooks.json` or its trust entries in `config.toml` does not cause this. The reproduction failed with the hooks untouched and succeeded after the daemon restart with the same hooks, which is what ruled them out. A hooks change is expected to appear as a review gate at startup (see the Codex gate notes in `CLAUDE.md`), not as a silent 30 s exit.
**Fix:** `codex app-server daemon restart`. It recreates the socket; a Codex session attached to the old daemon may be interrupted, so check for one first. Confirm with a fresh start that is still alive past 40 s, or with `codex app-server daemon version` (it reports the running app-server) and a live socket at the link's target. `codex --no-daemon` starts without the daemon, which sidesteps the daemon for one terminal; it does not change how the streamer spawns Codex.

---

### "Failed to start session — File not found:" via public URL

**When:** Session start works fine from `localhost` but the mobile app shows "Failed to start session — File not found:" (or similar) when connecting through `https://tb.example.com`.
**Cause:** The Cloudflare tunnel is returning `502 Bad Gateway`, not a real path error. The mobile app surfaces the raw error text from the JSON response, which can be misleading. The 502 is almost always the SYSTEM cloudflared config being stale and missing the tunnel hostname's ingress rule.
**Fix:** See "Tunnel returns 502 despite local server being healthy" above.

---

### "Failed to start session — ENOENT: no such file or directory, realpath '/Users/.../dev/Users/.../dev/...'" (Mac)

**When:** The mobile app shows a "Failed to start session" dialog with a doubled path like `realpath '/Users/<you>/Desktop/dev/Users/<you>/Desktop/dev/ai-tools/threadbase-streamer'`. Happens on Mac after a deploy that included Windows path fixes.
**Cause:** Commit `0e61299` added `relativePath.replace(/^[/\\]+/, "")` in `src/browse.ts` to fix Windows drive-root-relative paths. On Windows, a client sending `/foo` means "relative to drive root" and stripping the `/` is correct. On Mac, the mobile app sends the full absolute path (e.g. `/Users/<you>/Desktop/dev/ai-tools/threadbase-streamer`) — stripping its leading `/` turns it into a relative name, which `path.resolve` then joins onto `browseRoot`, doubling the path.
**Fix:** `src/browse.ts` now checks `process.platform !== "win32"` before deciding whether to strip. On Unix, absolute paths that contain a `/` after the first character are used directly; only bare names like `/projectA` get stripped. Windows behavior is unchanged.

---

### Server "Unreachable" on Wi-Fi vs. "Fetch failed" on cellular (iOS, over Tailscale)

**When:** A LAN server entry (`http://192.168.x.x:8766`) works on the same Wi-Fi but goes **"Unreachable"** off Wi-Fi (cellular/5G). Switching the entry to the machine's **Tailscale IP** (`http://100.x.x.x:8766`) changes the error to **"Fetch failed"** — and the streamer log shows **no request from the phone at all**. Fly/`https://` servers connect fine throughout.
**Cause:** Two stacked issues, both client-side:
- The LAN IP is unroutable when the phone leaves Wi-Fi → "Unreachable."
- iOS **App Transport Security (ATS)** exempts private RFC-1918 ranges (`192.168.x`, `10.x`, `172.16–31.x`) and `.local`, so plaintext `http://` works on Wi-Fi. But Tailscale's `100.64.0.0/10` (CGNAT) range is treated as **public**, so ATS **requires HTTPS** and blocks the plaintext `http://100.x` request *before it leaves the phone*. Hence "Fetch failed" with nothing in the server log. (You can `tailscale ping` the phone and `curl` the `100.x` IP from the host successfully and still see this — the block is in iOS, not on the wire.)
**Fix:** Put valid HTTPS in front of `:8766` with **Tailscale Serve** and point the app at the `https://<host>.<tailnet>.ts.net` hostname (no port — `https` defaults to 443; Serve proxies to 8766 internally). Use the hostname, not the IP (the cert won't match the IP). Full walkthrough incl. the one-time "Enable HTTPS" admin step and reboot persistence: **[remote-access/tailscale-serve.md](guides/remote-access/tailscale-serve.md)**.

---

### Resuming an old, idle conversation answers 409 `CONVERSATION_BUSY` {#resume-409-same-folder}

**When:** Resume returns 409 for a conversation weeks old with no process on it, but only in a project where some terminal is open (the mobile "Resume this conversation?" dialog).
**Cause:** The busy probe had a third signal, `process_cwd`: any discovered process whose working directory equalled the conversation's project path. It matches the folder, not the conversation, so one open `claude` made every conversation in that folder busy. Reproduced against prod: conversations 32 days old in `tb-streamer` and `tb-mobile` answered 409 with `detectedBy: ["process_cwd"]`, while 33- and 67-day-old ones in folders with no terminal resumed with 201.
**Fix:** The signal is gone; only a fresh JSONL write or a process whose argv names the same id answers 409. The server logs `[resume] busy <id> (<signals>)` with `detectedBy`, `likelyOwner` and `lastActivityMs` for every verdict, so a future false positive shows in the log. `{ force: true }` still bypasses.

---

## Discovered sessions / PTY not attached

### Session shows `Idle · 0 prompts` with blank terminal and `PTY_ATTACHED: false`

**When:** The mobile app shows a session as "Idle · X prompts" but with `0 prompts` in the detail view, the terminal is blank, and Session Info shows `PTY ATTACHED: false`. The session has a non-zero elapsed time.

**Cause:** This is a *discovered* session — tb-streamer found an externally-running `claude` process via `pgrep -x claude` that it did not start itself. `discoveredToResponse()` in `session-store.ts` always hard-codes `status: "idle"`, `promptCount: 0`, `ptyAttached: false` for every externally-discovered session, regardless of what that process is actually doing. The elapsed time reflects how long that process has been running.

**Is this a bug?** No — it is expected behavior. tb-streamer surfaces discovered processes so you know they exist, but it cannot inspect their state or attach a PTY to them retroactively.

**Fix:** None needed. The session entry closes when the external process exits. If you want to interact with the session in the app, stop Claude Code in the other terminal (Ctrl+C), then open the session from the app — once the process is no longer running, tb-streamer can resume it as a fully-managed session with PTY and terminal output.

---

## Session idle / on_hold

### Session transitions to `on_hold` unexpectedly

**When:** A session in `waiting_input` becomes `on_hold` after roughly a minute of inactivity, even though the user intended to resume it.
**Cause:** `IdleSweeper` runs every 30 s and puts any `waiting_input` session whose `lastActivityAt` is older than `idleTimeoutMs` (default: 60 000 ms) on hold. The PTY process is killed and status is set to `on_hold`.
**Fix:** Resume the conversation with `POST /api/sessions/resume` using the same `conversationId`. A new PTY session will be spawned against the existing conversation history. To raise the threshold, set `idle_timeout_ms` in `~/.threadbase/server.yaml` (e.g. `idle_timeout_ms: 300000` for 5 minutes) or pass `--idle-timeout 300000` on the CLI. Set to `0` to disable idle sweep entirely.

---

### `on_hold` session incorrectly shows as `failed` after server restart

**When:** A session that was `on_hold` before the server restarted is now listed as `failed`.
**Cause:** Running an older build of the streamer that does not include the `on_hold` status. The reconcile pass in older builds marks all non-terminal sessions (including `on_hold`) as `failed`.
**Fix:** Deploy the current build. The reconcile pass now treats `on_hold` as an intentional terminal-ish state and leaves it unchanged across restarts.

---

## Server / API issues

### Sessions show empty output on first request after startup

**When:** Hitting `/api/sessions/:id/output` immediately after the server starts returns an empty body.
**Cause:** The scanner (conversation history cache) has a warm-up period. Requests that arrive before the cache is ready return empty results.
**Fix:** The server awaits scanner readiness before accepting requests. If you see this, check whether the startup `await` in `server.ts` is present and the scanner's readiness promise resolves correctly.

---

### PTY cancel leaves Claude process running

**When:** Sending a cancel request does not stop the running Claude session.
**Cause (historical):** An earlier version sent `SIGHUP` instead of `SIGINT`. Claude ignores `SIGHUP` but responds to `SIGINT`.
**Fix:** PTY cancel must send `SIGINT`. Verify `pty-manager.ts` uses `SIGINT` for the cancel path, not `SIGHUP`.

---

### Session endpoint returns `404` for a known-good session

**When:** `/api/sessions/:id/output` returns 404 for a session that is visible in `/api/sessions`.
**Cause (historical):** An earlier version returned 404 for sessions that were discovered via process scanning but had no PTY-managed output buffer.
**Fix:** Untracked (discovered) sessions should return an empty output array, not 404. Verify `server.ts` distinguishes "session not found at all" (404) from "session exists but has no buffered output" (200 + empty array).

---

### `GET /api/providers` test returns `500` instead of `200` in local test runs

**When:** `__tests__/server.test.ts > StreamerServer > GET /api/providers > reports capabilities and compatibility for every provider` fails with `expected 500 to be 200`.
**Cause:** `providerHealth()` (`src/services/providers/providerHealth.ts`) runs `<exe> --version` against whatever `resolveClaudeExe()`/`resolveCodexExe()` resolve on the machine running the test — this endpoint deliberately probes the real installed binaries rather than a mock, so its test has no fixture to fall back on. On a machine where those binaries aren't resolvable/runnable in the sandboxed test environment (e.g. a limited `PATH`, or the binary itself failing to spawn), the route throws before `providerHealth()`'s own try/catch boundaries can turn that into a `warnings: [...]` response.
**Fix:** Confirm this isn't a regression before spending time on it — check out `main` in place (`git checkout main -- .`, don't switch branches) and re-run just this test; if it fails identically there, it's a pre-existing environment gap, not something your change broke. No code fix is implied by seeing this locally.

---

### `tb-streamer pair` (and the mobile app) return `401` even though the server is running

**When:** `POST /api/pair/start` returns 401, or the mobile app 401s on `/ws`, despite a healthy server on `localhost` (`/healthz` → 200).
**Cause:** The running server loads its API key from `~/.threadbase/server.yaml` **once at startup** and holds it in memory — it does not watch the file. If `server.yaml`'s `api_key:` line changed after the server started, the CLI/mobile (reading the current file) and the server (holding the old key) disagree, so every non-localhost request is rejected.
One way this happened historically: running the test suite from a checkout where `__tests__/security-hardening.test.ts` didn't sandbox the config path — its `/api/auth/rotate` tests rewrote the live `server.yaml` (fixed by resolving the config dir per call via `THREADBASE_CONFIG_DIR` in `src/auth.ts`).
**Fix:** Restart the supervised instance so it reloads the current key, then re-pair:

```bash
tb-streamer service restart
tb-streamer pair
```

Verify with `curl -s -o /dev/null -w '%{http_code}\n' -X POST -H "Authorization: Bearer $(awk '/^api_key:/{print $2}' ~/.threadbase/server.yaml)" http://localhost:8766/api/pair/start` → expect `200`.

---

## Launchd plist (macOS)

### Multiple Threadbase agents detected / EADDRINUSE on port 8766 at startup

**When:** Starting `tb-streamer serve` or running `tb-streamer service doctor` shows a warning about conflicting Threadbase streamer agents, or the server crashes immediately with `EADDRINUSE` on port 8766.
**Cause:** Two different install methods (Homebrew and `scripts/deploy.sh`) each register their own launchd agent. Homebrew uses `homebrew.mxcl.tb-streamer`; the deploy script uses `com.ronen.threadbase`. Running both binds port 8766 twice.
**Fix:** Keep only one. The streamer detects conflicts and prints actionable commands:

- **To remove Homebrew agent:** `brew services stop tb-streamer && brew uninstall tb-streamer`
- **To remove deploy.sh agent:** `launchctl bootout gui/$(id -u)/com.ronen.threadbase`

Legacy variants (`com.threadbase.streamer*`) are also detected. Run `tb-streamer service doctor` to see all loaded Threadbase agents.

---

### `launchctl kickstart` fails with `could not find service`

**When:** Running `launchctl kickstart "gui/$(id -u)/com.ronen.threadbase"` after a fresh deploy.
**Cause:** The plist existed from an old install pointing to a dev-workspace path. It was bootstrapped at some point, then the service was booted out without being re-bootstrapped.
**Fix:**
1. Run `launchctl bootout "gui/$(id -u)/com.ronen.threadbase"` (will fail if not loaded — that is fine).
2. Rewrite the plist so `ProgramArguments` points to `~/.threadbase/launchd-entry.cjs` (the shim, which `exec`s `cli.js`). Re-running `npm run deploy` does this automatically — `ensure_plist_healthy` detects and rewrites the stale layout.
3. Run `launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/com.ronen.threadbase.plist`.
4. Then `launchctl kickstart` will succeed.

**Stale-plist check:** even if the plist file exists, verify the `ProgramArguments` entry references `~/.threadbase/launchd-entry.cjs` (post-2026-05-30 shim) and not `~/.threadbase/cli.js` directly. If it points at `cli.js`, re-run `npm run deploy` to let the self-heal rewrite it.

---

### Mobile app shows session as `Idle 0s 0 prompts` immediately after start/resume — terminal stays blank

**When:** `POST /api/sessions/start` or `POST /api/sessions/resume` returns `201`/`202`, but the new session reports `status: idle`, `elapsedMs: 17–50`, `ptyAttached: false`, `lastOutput: ""`. The mobile app shows a blank terminal under "Idle 0s 0 prompts". Direct `claude --resume <uuid>` from a regular shell (with the same `cwd`) works fine. Affects every session, not specific UUIDs.
**Cause:** The launchd plist has no `EnvironmentVariables` block, so the streamer process inherits launchd's default `PATH=/usr/bin:/bin:/usr/sbin:/sbin`. `resolveClaudeExe()` returns the bare string `"claude"`, expecting `PATH` to find it — but `claude` lives in `/opt/homebrew/bin/claude` (Apple Silicon) or `/usr/local/bin/claude` (Intel), neither of which is on the inherited `PATH`. `node-pty` calls `execvp("claude", …)`, which fails with `ENOENT`; the child exits in milliseconds with no output. The streamer's `handleExit` sets `status=idle` (since the early-exit diagnostic only runs for non-zero exits with empty buffers, and `failureReason` is never propagated to the response anyway).
**Diagnosis:** `launchctl print "gui/$(id -u)/com.ronen.threadbase" | grep -A5 'environment ='` — if there is no `PATH => …` entry pointing at `/opt/homebrew/bin` or `/usr/local/bin`, the plist is the problem. To confirm, simulate the broken environment:
```sh
env -i PATH=/usr/bin:/bin:/usr/sbin:/sbin HOME=$HOME /usr/local/bin/node -e "
const pty = require('/Users/$USER/.threadbase/node_modules/node-pty');
const p = pty.spawn('claude', ['--dangerously-skip-permissions','--version'], { name:'xterm', cols:120, rows:40, cwd:'/tmp', env:process.env });
let out=''; p.onData(d=>out+=d); p.onExit(({exitCode})=>console.log('exit', exitCode, 'len', out.length));
setTimeout(()=>p.kill(), 1500);
"
```
This reproduces the instant exit (`exit 1 len 0`) when `PATH` is missing the Homebrew/local prefixes.
**Fix:** Add the `EnvironmentVariables` block to `~/Library/LaunchAgents/com.ronen.threadbase.plist`:
```xml
<key>EnvironmentVariables</key>
<dict>
  <key>PATH</key>
  <string>/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin</string>
  <key>HOME</key>
  <string>/Users/<your-user></string>
</dict>
```
Then bootout + re-bootstrap (a kickstart alone does **not** pick up env changes — launchd reads the plist at bootstrap time):
```sh
launchctl bootout "gui/$(id -u)/com.ronen.threadbase"
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/com.ronen.threadbase.plist
```
Re-run `npm run deploy` afterwards if you want the deploy-script self-heal (see below) to lock the plist in.

**Defense in depth:** `src/platform.ts` (`resolveClaudeExe`) now also probes `/opt/homebrew/bin/claude` and `/usr/local/bin/claude` on macOS via `which`, so even a degraded `PATH` resolves to an absolute path. This keeps a misconfigured plist from completely breaking the streamer.

---

### Server runs but binds to port 3456 instead of 8766

**When:** Healthcheck on `http://localhost:8766/healthz` fails with "couldn't connect", but `~/.threadbase/logs/stdout.log` shows `Listening on http://localhost:3456`. `~/.threadbase/server.yaml` clearly has `port: 8766`.
**Cause:** `cli.js serve` does not honour the `port:` key from `server.yaml` — the port must come from the CLI flag `--port`. If the launchd plist's `ProgramArguments` has only `["node", "cli.js", "serve"]` with no `--port`, the server falls back to its built-in default (3456).
**Fix:** Edit `~/Library/LaunchAgents/com.ronen.threadbase.plist` so `ProgramArguments` includes the port flag (and `--verbose` for log parity with the deploy script):

```xml
<key>ProgramArguments</key>
<array>
  <string>/usr/local/bin/node</string>
  <string>/Users/ronen/.threadbase/launchd-entry.cjs</string>
  <string>serve</string>
  <string>--port</string>
  <string>8766</string>
  <string>--verbose</string>
  <string>--prod</string>
</array>
```

(The shim at `launchd-entry.cjs` is the post-2026-05-30 layout; it `exec`s `cli.js`. The trailing `--prod` tells the action to skip dev-takeover logic.)

Then bootout + re-bootstrap to apply (launchd reads the plist at bootstrap time, not at every kickstart):
```sh
launchctl bootout "gui/$(id -u)/com.ronen.threadbase" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/com.ronen.threadbase.plist
launchctl kickstart "gui/$(id -u)/com.ronen.threadbase"
```

---

### `launchctl print` reports a non-existent plist `path`

**When:** `launchctl print "gui/$(id -u)/com.ronen.threadbase"` shows `path = /some/old/location/com.ronen.threadbase.plist`, but that file no longer exists on disk. The service is still `state = running` and serving requests.
**Cause:** launchd caches the path of whichever plist was last bootstrapped. If that plist file was deleted or moved (e.g. a dotfiles symlink was overwritten by a real file copy), launchd keeps the path string in its in-memory metadata even though the on-disk file is gone. The running process is fine — launchd only reads the plist at bootstrap time, so the program continues to execute normally.
**Why it matters:** future `kickstart -k` calls still work, but they restart the program string launchd cached at bootstrap, not whatever the canonical plist now contains. Edits to `~/Library/LaunchAgents/com.ronen.threadbase.plist` are silently ignored until the next bootout/bootstrap cycle.
**Fix:** Bootout the stale entry and re-bootstrap from the canonical plist path:
```sh
launchctl bootout "gui/$(id -u)/com.ronen.threadbase"
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/com.ronen.threadbase.plist
launchctl kickstart "gui/$(id -u)/com.ronen.threadbase"
```
After this, `launchctl print` should show `path = /Users/<you>/Library/LaunchAgents/com.ronen.threadbase.plist`.

---

### Deploy reports success but the running process predates the build

**When:** `npm run deploy` reports `✓ healthcheck passed: {"ok":true,"version":"0.1.0+<sha>"}` and `✓ deploy complete`. But `ps -o pid,etime` on the listening node shows an elapsed time longer than the deploy itself, and `launchctl print` reports a `path` to a plist that no longer exists.
**Cause:** This is a benign confusion, not a deploy failure. Three signals were misread:
1. The PID's `etime` looks "too old" because investigation took longer than expected — `etime` keeps growing while `ps` is invoked, so a 30-second-old process can show 30+ minutes of elapsed time after a long debugging session.
2. The shim path on `program = /usr/local/bin/threadbase-streamer` looks suspicious but is a real symlink chain that resolves to `~/.threadbase/cli.js`.
3. The stale `path` in `launchctl print` (see above) makes the service look like it's loaded from a missing file.

The deploy is actually fine if the healthcheck reports the new SHA. To verify:
```sh
curl -sS http://localhost:8766/healthz   # should report new SHA
ps -o pid,lstart,command -p $(pgrep -f 'threadbase.*serve')   # STARTED column should match symlink mtime
ls -la ~/.threadbase/cli.js              # symlink target should be the new release
```
Only re-bootstrap (above section) if you actually need launchd's cached metadata to reflect the canonical plist.

---

## Prod/dev coordination

The streamer can be supervised by launchd ("prod") or run ad-hoc from a shell ("dev"). They coordinate via `~/.threadbase/prod-suspended.json`. Background and the marker decision table are in [CLAUDE.md](../CLAUDE.md) under "Prod/dev coordination (macOS)".

### Prod is down but `launchctl list` shows the agent loaded and exiting cleanly *(macOS)*

**When:** `tb-streamer service status` prints `agent: loaded, pid: (none)`. `launchctl print "gui/$(id -u)/com.ronen.threadbase" | grep last\ exit` shows `0`. `~/.threadbase/prod-suspended.json` exists.
**Cause:** The suspension marker is present, so the shim is exiting 0 on every launchd start attempt. Because the plist has `KeepAlive: SuccessfulExit=false`, launchd does not respawn. Two sub-cases:
- `userHeld: true` → a dev session previously took the port and exited cleanly (SIGINT / SIGTERM). Prod is intentionally held down.
- `userHeld: false` and `devPid` is still alive → a dev session is currently using the port; this is expected.
- `userHeld: false` and `devPid` is dead → stale marker. Should not happen because the shim auto-clears it on the next launchd retry; if you see it, the agent may have been booted out (`launchctl list` would not show it).

**Diagnosis:** `cat ~/.threadbase/prod-suspended.json | jq` and check `userHeld` + whether `devPid` is alive (`ps -p <devPid>`).

**Fix:**
- If `userHeld: true` and you want prod back: `tb-streamer service start` (clears marker + kickstarts).
- If `devPid` is alive: nothing to do; the dev session is using the port. Confirm with `lsof -iTCP:8766 -sTCP:LISTEN`.
- If marker looks stale: `tb-streamer service doctor --fix` (clears markers whose `devPid` is dead and `userHeld` is false).

---

### `tb-streamer serve` hangs on a prompt and there is no TTY *(macOS)*

**When:** Running `tb-streamer serve` from a non-interactive context (CI, a background job, a launchd-but-not-marked-prod plist) and the process appears to hang.
**Cause:** Prod is running on the requested port, the action enters the conflict path, and the interactive prompt is reading from a closed stdin.
**Fix:** Pass `--replace-prod` (always take the port) or `--port <N>` with a different port. For launchd-spawned services, the shim's plist already includes `--prod` which short-circuits the prompt logic entirely; if you wrote a custom plist, add `--prod`. `--prod` does not switch config — ad-hoc `serve` and supervised prod both read `~/.threadbase/`. See [guides/prod-dev-lifecycle.md](guides/prod-dev-lifecycle.md#one-config-two-invocation-modes).

---

### Dev process crashed but launchd isn't restarting prod *(macOS)*

**When:** Dev process was killed (`kill -9`, OOM, panic). Marker file at `~/.threadbase/prod-suspended.json` still exists with `userHeld: false` and the dead PID. Prod still appears down.
**Cause:** Crash recovery happens inside the shim. The shim only runs when launchd attempts a start; with `KeepAlive: SuccessfulExit=false` launchd waits for a non-zero exit OR an explicit `kickstart`. The previous start exited 0 (from the live-dev branch), so launchd is idle.
**Fix:** `tb-streamer service start` (clears the marker and kickstarts). On the next start attempt the shim sees no marker and `exec`s `cli.js`. Or run `tb-streamer service doctor --fix` if you want the marker cleared without restarting prod.

---

### Plist still references `cli.js` directly after upgrade *(macOS)*

**When:** `cat ~/Library/LaunchAgents/com.ronen.threadbase.plist | grep ProgramArguments -A8` shows `<string>$HOME/.threadbase/cli.js</string>` instead of `launchd-entry.cjs`. Symptoms: `--replace-prod` works but a clean dev exit doesn't suppress prod because the shim isn't in the chain.
**Cause:** Old plist from before the lifecycle work was deployed. The deploy script's `ensure_plist_healthy` self-heals this on the next `npm run deploy`, but if you haven't re-deployed yet the old layout persists.
**Fix:** `cd <repo> && npm run deploy` — the self-heal rewrites three stale layouts: missing `EnvironmentVariables`, ProgramArguments pointing at `cli.js`, and bare-bool `KeepAlive`. Backup is saved to `*.plist.bak.<epoch>`.

---

### Marker file is malformed (manual edit gone wrong) *(macOS)*

**When:** `tb-streamer service status` logs `marker at /Users/.../prod-suspended.json is malformed; treating as absent`.
**Cause:** `readMarker` validates via the `MarkerSchema` (zod). Any missing field, wrong type, or invalid `shimVersion` returns null. JSON parse errors do the same.
**Fix:** The shim already treats malformed markers as absent. Delete the file: `rm ~/.threadbase/prod-suspended.json` and then `tb-streamer service start` to restore prod.

---

### `tb-streamer service status` reports `agent: NOT loaded` after a successful deploy *(Windows)*

**When:** `scripts\deploy.ps1` finished without errors, but `tb-streamer service status` says the task isn't loaded.
**Cause:** Either the task name differs from `Threadbase` (e.g. `$env:THREADBASE_TASK_NAME` was set during install but isn't exported in the shell where you ran the status command), or the task was disabled by an earlier `tb-streamer service stop`.
**Diagnosis:** `Get-ScheduledTask -TaskName Threadbase` from a fresh PowerShell — if it returns the task with `State: Disabled`, run `tb-streamer service start` to re-enable + start. If it reports "not found", confirm `$env:THREADBASE_TASK_NAME` matches at both deploy time and runtime.

---

### `tb-streamer serve` from a dev shell hangs without printing the prompt *(Windows)*

**When:** Port 8766 is bound (prod is running). You run `tb-streamer serve` from a regular PowerShell. Nothing happens for >30s.
**Cause:** `process.platform === "win32"` so the dev branch fires, but `readline.question` is waiting on a stdin that's been redirected (e.g. running inside a non-terminal IDE pane or under PowerShell ISE).
**Fix:** Run from `cmd.exe` or `powershell.exe` directly, not from VS Code's integrated terminal in a backgrounded debug session. Or pass `--replace-prod` to skip the prompt entirely.

---

### `--replace-prod` succeeds but prod restarts immediately *(Windows)*

**When:** `tb-streamer serve --replace-prod` reports "prod stopped" but within seconds the same port is reclaimed by the prod task.
**Cause:** Task Scheduler's `Stop-ScheduledTask` returns before the underlying node process exits. If the at-logon trigger has retried, a second instance can start in the window between dev's bind attempt and the OS releasing the port.
**Fix:** Verify the task is disabled: `Get-ScheduledTask -TaskName Threadbase | Select-Object State` should show `Disabled`. If it shows `Ready`, the disable failed; re-run from an elevated PowerShell. If it's already Disabled but the port is still held, find and kill the lingering process: `netstat -ano | findstr :8766` shows the PID; `Stop-Process -Id <pid> -Force`.

---

### `task-scheduler.getAgentPid()` returns null even though the task is running *(Windows)*

**When:** `tb-streamer service status` shows `agent: loaded, pid: (none)`. `Get-Process node` shows a node process. `netstat -ano | findstr 8766` shows the port bound.
**Cause:** The WMI query in `getAgentPid` filters by `CommandLine -like '*cli.js*serve*'`. If `launch.cmd` was hand-edited to use a different invocation pattern, the query returns nothing.
**Fix:** Either revert `launch.cmd` to the deploy-script-generated form (run `npm run deploy:windows` to trigger `Repair-LaunchCmd`), or update the WMI filter in `src/lifecycle/task-scheduler.ts` to match your custom command line.

---

## Native modules / ABI mismatches

### `better-sqlite3` `ERR_DLOPEN_FAILED` after a Node major upgrade

**When:** Server starts and accepts requests, but `~/.threadbase/logs/stderr.log` repeats:
```
ConversationCache failed to open (running without cache):
The module '…/better-sqlite3/build/Release/better_sqlite3.node' was compiled
against a different Node.js version using NODE_MODULE_VERSION 127.
This version of Node.js requires NODE_MODULE_VERSION 141.
{ code: 'ERR_DLOPEN_FAILED' }
```
The mobile session list still works — just slower, since every request scans JSONL files instead of hitting the SQLite cache.
**Cause:** Node was upgraded (e.g. system Node went from v22 to v24) after the streamer was deployed. `better-sqlite3`'s prebuilt `.node` binary at `~/.threadbase/releases/node_modules/better-sqlite3/build/Release/` is locked to the old `NODE_MODULE_VERSION`. The streamer catches the load error and degrades gracefully: cache disabled, server continues.
**Fix:** Rebuild the native module against the current Node — but use the **same Node binary launchd runs** (not whatever your shell's `node` resolves to). The launchd plist hardcodes `/usr/local/bin/node`; if your shell uses nvm or another Node manager, `npm rebuild` will silently produce a binary for the wrong ABI and the error will persist after restart.

```sh
# Compare the two Nodes first — if they differ, you must use the service's npm explicitly:
/usr/local/bin/node -p "process.versions.modules + ' (' + process.version + ')'"
node -p "process.versions.modules + ' (' + process.version + ')'"

# Rebuild with the service's npm (PATH override ensures node-gyp finds the v24 headers):
cd ~/.threadbase/releases && PATH="/usr/local/bin:$PATH" /usr/local/bin/npm rebuild better-sqlite3
launchctl kickstart -k "gui/$(id -u)/com.ronen.threadbase"
```

If the `releases/` directory has no `package.json` to rebuild from, the simpler fix is to wipe the cached `node_modules` and let the next deploy rehydrate it from a fresh `npm install` against the current Node:
```sh
rm -rf ~/.threadbase/releases/node_modules
npm run deploy
```

**Diagnosis cue:** the error is non-fatal — the server keeps running. If you only check `/healthz` you won't notice. Look in stderr.log if the mobile app feels noticeably slower after a Node upgrade.

**Confirming the fix worked:** after `kickstart -k`, the *file* `stderr.log` is appended to, not truncated, so old errors stay visible. To verify the fresh process is clean, truncate the log first:
```sh
: > ~/.threadbase/logs/stderr.log
launchctl kickstart -k "gui/$(id -u)/com.ronen.threadbase"
sleep 3
cat ~/.threadbase/logs/stderr.log   # should be empty if the cache loaded successfully
```

---

### `npm test` (and therefore `npm run deploy`) fails with `NODE_MODULE_VERSION` mismatch on `better-sqlite3`

**When:** Running `npm run deploy` (or `npm test` directly) shortly after a system Node upgrade. The test step prints dozens of failures shaped like:
```
The module '.../node_modules/better-sqlite3/build/Release/better_sqlite3.node'
was compiled against a different Node.js version using
NODE_MODULE_VERSION 127. This version of Node.js requires
NODE_MODULE_VERSION 137.
→ Cannot read properties of undefined (reading 'close')
```
The `Cannot read properties of undefined` is a red herring — it's the `afterEach` calling `.close()` on a `cache` variable that was never assigned, because `ConversationCache.open()` threw on the native `require`.

**Cause:** Sibling problem to the "deployed `releases/node_modules` after a Node major upgrade" entry above — but for the *repo's* `node_modules`, not `~/.threadbase/releases/node_modules`. The repo's prebuilt `better-sqlite3` binary is locked to whatever Node ABI was current when `npm install` last ran. Once the system Node moves to a new major (or sometimes minor) the ABI no longer matches and every test that touches the cache fails.

**Fix:** `npm test` (and `npm run deploy`) now run `npm rebuild better-sqlite3` automatically via a `pretest` hook — just re-run the failing command and it will self-heal:
```sh
npm run deploy
```
If you also see `node-pty` complain (it didn't in this incident, but it's the other native dep), rebuild it manually: `npm rebuild node-pty`.

**The self-heal does NOT work when your shell's Node and the deploy script's Node differ**, and this is the common case on a machine using nvm.
`scripts/deploy.sh` runs in a subshell that does not load nvm's lazy-init function, so its `node` falls back to the system install — typically `/opt/homebrew/bin/node` — while your interactive shell resolves the `.nvmrc` version through nvm's shell function.
Each side's rebuild then produces a binary for its own ABI and breaks the other, so the deploy fails on a check that passes when you run it by hand seconds later.

```sh
# The tell — these must agree, and under nvm they usually do not:
node -p "process.version + ' ABI ' + process.versions.modules"                  # your shell
bash -c 'node -p "process.version + \" ABI \" + process.versions.modules"'      # what deploy.sh sees
```

Two things make this harder to escape than it looks.
`npm rebuild better-sqlite3` reports success while rebuilding for the *invoking* Node, so a "successful" rebuild is what breaks the other side.
And `preinstall` (`scripts/check-native-abi.mjs`) refuses to let `npm install` run at all while a stale binary is present, then recommends `npm rebuild` — so the two documented remedies deadlock against each other.
The checker exits 0 when no binary exists, which is why deleting `node_modules` first is the only reliable escape.

```sh
# Deploy with the pinned Node on PATH — this is also the Node the launchd plist runs:
rm -rf node_modules && npm install
PATH="$HOME/.nvm/versions/node/$(cat .nvmrc)/bin:$PATH" npm run deploy
```

**Staying on the right Node version:** the repo pins its Node version in `.nvmrc`. Use your version manager's auto-switch to avoid stale ABIs in the first place:

- **macOS / Linux (nvm):** `nvm use` in the repo root, or add `nvm use --silent` to your shell's `cd` hook via `nvm`'s `--auto-use` option.
- **Windows (fnm):** install [fnm](https://github.com/Schniz/fnm), then add `fnm env --use-on-cd | Out-String | Invoke-Expression` to your PowerShell profile (`$PROFILE`). fnm reads `.nvmrc` automatically on `cd`.
- **nvm-windows:** reads `.nvmrc` but requires a manual `nvm use` — no auto-cd hook.

**Diagnosis cue:** the `NODE_MODULE_VERSION 127 / 137` mismatch is the real signal. If you only see "Cannot read properties of undefined (reading 'close')" you're looking at the cascade, not the cause — scroll up in the test output for the `NODE_MODULE_VERSION` line.

---

### `npm ci` succeeds but `better-sqlite3` has no binding at all (npm ≥ 12) *(historical — v12 only)*

**When:** A fresh clone or a new worktree on npm 12+. `npm ci` exits 0, but every test touching the cache fails, and the visible error is usually the same red herring as the entry above — `Cannot read properties of undefined (reading 'close')` in an `afterEach`, or `Error: Could not locate the bindings file`. The tell is at the end of the install output, not in the test output:
```
npm warn install-scripts 6 packages had install scripts blocked because they are
not covered by allowScripts. Run `npm install-scripts ls` to review.
```
> **This does not happen any more, and the fix below is now the wrong thing to do.** It described `better-sqlite3` **v12**, which built its binding in an `install` script. v13 has no `install` script and ships `prebuilds/<platform>-<arch>.node` for all eight targets the project supports — win32 x64/arm64, darwin x64/arm64, linux x64/arm64, linuxmusl x64/arm64 — so a scripts-blocked install still yields a working module. Verify by executing it, never by looking for a file: `node -e "require('better-sqlite3')"`. There is no `build/` directory under v13 at all. Kept because the diagnosis cue is still useful if you meet a v12 lockfile on an old branch. Jump to the `gyp ERR! find VS` entry above for what to do today.

**Cause (v12):** npm 12 blocks dependency install scripts by default. `better-sqlite3` v12 built its native module in an `install` script, so a blocked install left `build/Release/better_sqlite3.node` absent entirely. This is **not** an ABI mismatch — there is no binary to mismatch, so the `NODE_MODULE_VERSION` line the entries above tell you to look for never appears, and `scripts/check-native-abi.mjs` passes (it exits 0 when no binary exists).

Only `better-sqlite3` is affected. The other blocked packages are fine without their scripts: `node-pty` ships `prebuilds/<platform>/pty.node`, `fsevents` ships `fsevents.node`, and `esbuild` resolves through its platform package. The root project's own `preinstall`/`pretest`/`prepare` hooks are unaffected — npm gates *dependency* scripts only.

**Fix (v12 only — do not apply on `main`):** `package.json` carried an `allowScripts` field naming the one package allowed to build:
```jsonc
"allowScripts": { "better-sqlite3": true }
```
A plain `npm ci` then produced the binding. **On `main` today `allowScripts` lists only `node-pty`, and putting `better-sqlite3` back would re-enable exactly the compile `ci.yml` and `release.yml` exist to avoid** — a compile that produces a binary already on disk, on runners that may have no C++ toolchain to produce it with.

**Never copy `build/Release/*.node` from another checkout to work around this.** Branches pin different majors — `main` and the integration branches have differed by a full major (11.x vs 12.x) — and a binding from the wrong major loads without complaint and then misbehaves in ways that look like product bugs. It also silently invalidates whatever test run you were trying to verify. Under v13 the directory does not exist, so its *absence* proves nothing either: prove the module loads instead.

**CI: both workflows now go the other way.** Since `better-sqlite3` v13 there is nothing to allow — it ships `prebuilds/<platform>-<arch>.node` for all eight platforms and has no `install` script, so npm *synthesises* `node-gyp rebuild` from its `binding.gyp` and compiles a binary that is already on disk. `ci.yml` and `release.yml` therefore install with `npm ci --ignore-scripts` and re-run the root scripts that matter by hand; see the `gyp ERR! find VS` entry above.

`release.yml` had no flag on any of its three `npm ci` calls until 2026-09-05 and rode npm's default instead — which is not stable, because npm 12 honours `allowScripts` and npm 10/11 ignore it. The build matrix installed clean at 21:15 and died in `node-gyp rebuild` at 01:22 with nothing in the repo changed, and since the publish job needs every build to succeed, the release for #781 never cut and a merged fix sat on `main` unpublished. `__tests__/ci-workflow.test.ts` now asserts the flag on every install step in both workflows.


---

### Nested `@threadbase-sh/scanner` `better-sqlite3` binding never built *(resolved — scanner ≥ 0.14.6)*

**When:** `npm test` (or the server itself, run from a dev checkout) logs `cache.warmup_failed` with `Could not locate the bindings file`, and any endpoint that depends on the SQLite cache — `POST /api/sessions/resume`, `GET /api/conversations/count`, etc. — returns `500` instead of its documented status. The stack trace path ends in `node_modules\@threadbase-sh\scanner\node_modules\better-sqlite3\build\...\better_sqlite3.node`, **not** the top-level `node_modules\better-sqlite3`.
**Cause:** `@threadbase-sh/scanner` vendors its own `better-sqlite3` dependency rather than sharing the repo's top-level one. `npm install`/`npm ci` on Windows without Visual Studio Build Tools installed silently fails to compile this *nested* copy's native binding — unlike the top-level `better-sqlite3` binding, which this repo already handles (see the `npm install --ignore-scripts` entry above). This is a build-time failure with a runtime symptom: the install itself doesn't error loudly, so it's easy to reach a deploy or test run without noticing the nested binding never got built.
> **Resolved by a dependency bump, not by installing a compiler.** `@threadbase-sh/scanner` 0.14.6 declares `better-sqlite3: ^13.0.3`, the same range the root does, so npm dedupes to a single top-level copy and there is no nested binding to build. Confirm on any checkout with `npm ls better-sqlite3` — one `deduped` line under the scanner and one top-level entry means this entry does not apply. Kept for anyone on a branch that predates the bump, where the scanner pinned `11.10.0`.

**Fix (pre-0.14.6 only):** No general fix short of installing Visual Studio Build Tools so the nested `better-sqlite3` compiles during install. If you just need to keep working, treat cache-dependent 500s during local testing on this box as expected and measure with `persistent:false` where the test/tool supports it, rather than chasing them as regressions.

**Do not install Visual Studio to fix a *current* checkout.** Nothing on `main` needs a compiler — see [docs/guides/windows-setup.md](guides/windows-setup.md).
**Diagnosis cue:** confirm the failure predates your change by checking out `main` in place (`git checkout main -- .` without switching branches, so `node_modules` stays put) and re-running the same test — if it fails identically against `main`, it's this pre-existing environment issue, not something your change introduced.

---

## Menubar packaging

The menubar (`vendor/menubar`) is shipped as an installed `.app` under `/Applications/Threadbase Menubar.app`. On macOS `scripts/deploy.sh` keeps it current: when `vendor/menubar` pins a newer version than the installed one, the deploy downloads that release's notarized `.dmg`, verifies it and swaps the app ([deploy-internals](guides/deploy-internals.md#menubar-install)). A local electron-builder build is only for working on the menubar itself. Several gotchas emerged during the initial rollout — collected here.

### `npm run package:mac` aborts with `CSSMERR_TP_CERT_REVOKED`

**When:** Building the menubar on a Mac whose login keychain has any revoked code-signing identity (commonly a stale Apple Development cert from a previous device or EAS-managed build).
**Cause:** electron-builder auto-discovers signing identities by scanning the keychain. If `mac.identity` is unset and the first match is a revoked cert, `codesign --verify` aborts the build with `CSSMERR_TP_CERT_REVOKED`.
**Fix:** the menubar's `electron-builder.config.js` sets `mac.identity` conditionally. When `APPLE_TEAM_ID` is unset (work-Mac path), `identity` is explicitly `null` — forcing ad-hoc signing and bypassing keychain discovery. When `APPLE_TEAM_ID` is set (signing-config sourced), `identity` becomes `"(<team>)"` so only certs belonging to that team are considered. Don't remove the conditional even if your keychain happens to be clean today.

### `Application entry file "dist/main.js" … does not exist` despite the file being present

**When:** Running `npm run package:mac:dir` and seeing the build fail with this error, even though `dist/main.js` clearly exists.
**Cause:** electron-builder isn't loading `electron-builder.config.js`. Auto-discovery only handles `.yml` / `.yaml` / `.json` configs; `.js` configs require explicit `-c <path>`. Without the flag, electron-builder uses only the `package.json` `build` block (or its defaults) — which point at different output dirs, different `productName`, and may not match the rest of the toolchain.
**Fix:** the `package:mac` and `package:mac:dir` scripts in `vendor/menubar/package.json` already pass `-c electron-builder.config.js`. If invoking `npx electron-builder` by hand, pass it yourself.

### `open -a "Threadbase Menubar"` launches the wrong `.app`

**When:** After installing the menubar (via the `deploy-menubar` skill or a manual `package:mac:dir` build), the running process is from `vendor/menubar/release/mac-arm64/...` instead of `/Applications/Threadbase Menubar.app`.
**Cause:** macOS LaunchServices caches a registry of `.app` bundles by ID, and `open -a "<name>"` resolves through that registry. If the cache was populated by a previous `package:mac:dir` run (which left a `.app` under `release/`), it can win over the freshly-installed copy.
**Fix:** after copying the new bundle into place, refresh the registry and launch by direct path (not `open -a`): `lsregister -f /Applications/Threadbase\ Menubar.app && open /Applications/Threadbase\ Menubar.app`.

### Tray icon is invisible on a dark menu bar

**When:** Menubar runs (verified via `pgrep -f "Threadbase Menubar"`) but no tray icon appears on the menu bar.
**Cause:** the tray PNGs are state-coloured rounded squares (dark green / near-black / dark red) on a transparent background. Against macOS Dark-mode menu bars, the dark-green / near-black variants have very low contrast — the icon is rendered but easy to miss.
**Fix:** confirm the icon is actually there before assuming it's broken. Check the right side of the menu bar carefully, or hide a few icons with Bartender / Hidden Bar to make space. Long-term fix is to switch to template-image style (monochrome glyph that auto-tints to match menu bar appearance) — tracked but not implemented.

### `git submodule update --init` resets `vendor/menubar` to an older SHA

**When:** Running the submodule-init step (e.g. via the `deploy-menubar` skill) *before* the parent's submodule pointer has been bumped.
**Cause:** `git submodule update --init` is destructive. If the parent repo's pinned SHA is older than the working tree of the submodule, the working tree is reset to the pinned SHA — wiping uncommitted submodule work.
**Fix:** when iterating on the menubar:
1. Always commit and push the submodule first
2. Bump the submodule pointer in the parent (`git add vendor/menubar`) and commit
3. Only then re-run anything that might call `git submodule update`

If you've already lost work, it's not gone if you pushed: `git -C vendor/menubar fetch origin main && git -C vendor/menubar reset --hard origin/main`.

### Menubar shows "A JavaScript error occurred in the main process" (ENOENT tray icon) every few seconds

**When:** The menubar is running *from source* (`electron.exe` under `vendor/menubar/node_modules`, the usual setup on Windows and Linux, where nothing installs a packaged app), and `vendor/menubar` was then moved to another commit — `git submodule update`, a branch switch, or checking out a tag. Observed 2026-10-28 moving the submodule from menubar 0.2.6 to 0.3.2, which renamed `tray-icon-online@2x.png` to `tray-icon-online{Template,-light}@2x.png`.
**Cause:** the running app executes the `dist/` it was built from (gitignored, untouched by the checkout) but reads icons from the checkout's `assets/`. Old code asked for a file the new checkout no longer has, and before menubar's never-throw icon loader the `fs.readFileSync` sat inside the `status-update` IPC handler, so every 5 s poll raised an uncaught exception and a new modal dialog.
**Fix:** kill every menubar `electron.exe`, rebuild, relaunch one instance:
```powershell
Get-Process electron -ErrorAction SilentlyContinue | Stop-Process -Force
Set-Location vendor\menubar; npm run build   # npm ci first only if package.json dependencies changed
```
then launch as in the `deploy-menubar` skill (Step 6). Any time the submodule moves under a running source copy, rebuild and restart it — menubar releases with the never-throw loader degrade a missing icon instead of raising dialogs, but stale code is still stale.

## Auto-update

### `threadbase-streamer update` prints "No update config found"

**When:** First invocation on a fresh install, before `~/.threadbase/update.yaml` exists.
**Cause:** Auto-update is opt-in. Without the config file the updater refuses to guess a repo.
**Fix:** copy `update.yaml.example` from the repo root to `~/.threadbase/update.yaml` and edit. The minimum required line is `github_repo: <owner>/<name>`.

### Scheduled updater installed but never fires

**When:** `scripts/install-auto-update.sh` (or `.ps1`) reported success, but `~/.threadbase/logs/updater.log` is empty hours later.
**Possible causes:**
1. `auto_update:` was not set to `true` in `update.yaml` at install time. The installer skips registration silently in that case. **Fix:** edit `update.yaml`, then rerun the installer to register the job.
2. macOS: the launchd plist's `StartInterval` is measured in seconds, not minutes. Confirm via `launchctl list | grep updater`.
3. Linux: the systemd timer isn't enabled. `systemctl --user list-timers | grep threadbase` should show next-fire time.
4. Windows: a typo in `poll_interval_minutes` results in a task with no repetition. `Get-ScheduledTask -TaskName Threadbase-Updater | Get-ScheduledTaskTrigger` shows the actual schedule.

### `sha256 mismatch` on every install attempt

**When:** Updater fails right after download with `sha256 mismatch for threadbase-streamer-...`.
**Cause:** The release's `manifest.json` and the tarball it references were produced on different runs (or different commits) and don't agree on the hash. This typically means the matrix workflow uploaded a partial set before the manifest job ran.
**Fix:** re-run the failed matrix job(s) on the same release, or delete the GitHub release and re-trigger `release.yml`. The updater's refusal is correct — never bypass the hash check.

### Active-session check defers forever

**When:** `threadbase-streamer update` prints `Deferred: cannot determine active sessions (...)` repeatedly, even when no sessions are running.
**Cause:** The running streamer is reachable but returning errors to `GET /api/sessions?status=...`. Different from "streamer down" which would `proceed` instead of `defer`.
**Fix:** check the streamer's stderr log for what's actually breaking the request. As an interrupt-safe one-off, use `threadbase-streamer update --force` to override the defer. Don't make `--force` your scheduled-job flag — it interrupts live sessions.

### POST /api/__update returns 401 even with the correct shared secret

**When:** Webhook caller is signing with the right secret but receives 401.
**Cause:** the signature is over the *exact raw body bytes*. The most common mistake: signing a pretty-printed JSON string but POSTing minified JSON (or vice versa), or signing with a trailing newline the body doesn't include.
**Fix:** ensure caller signs and sends byte-identical content. The verifier expects either a bare hex string or `sha256=<hex>` in the `X-Threadbase-Signature` header.

### Update succeeds but `current` still points at the old version on Windows

**When:** Streamer restarts on the old version after a reported-successful update.
**Cause:** the copy-deploy hit `EBUSY` because the streamer was still holding open handles inside `current/dist/cli.cjs`. `stopService()` should have been called first; if it failed silently, the copy completes on the `.new` directory but `rename` won't overwrite the live tree.
**Fix:** run `Stop-ScheduledTask -TaskName Threadbase`, then `scripts/install-auto-update.ps1` won't be needed — just rerun `threadbase-streamer update`. If this is repeatable, file a bug — `install.ts` is supposed to handle this on Windows.

---

## PTY / terminal output

### Every session start fails with `posix_spawnp failed.` and nothing else

**When:** The mobile app shows *"Failed to start session — posix_spawnp failed."* on every attempt. The server logs `[start] failed to start session: posix_spawnp failed.` and `POST /api/sessions/start → 500`. Pairing, the WebSocket and every other route work normally.

**Cause:** `node-pty`'s helper binary lost its execute bit. The prebuilt `spawn-helper` ships executable, but an install that ran with postinstall scripts blocked (a sandboxed or `--ignore-scripts` install) leaves it `-rw-r--r--`, and `node-pty` then fails with a message that names nothing actionable.

**Diagnosis:**

```bash
ls -l node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper
# broken:  -rw-r--r--
# working: -rwxr-xr-x
```

Swap `darwin-arm64` for your platform's directory.

**Fix:**

```bash
chmod +x node_modules/node-pty/prebuilds/*/spawn-helper
```

No restart is needed — `node-pty` spawns per session, so the next attempt picks it up. If a reinstall keeps clearing it, the install is running without postinstall scripts; re-run it with scripts enabled rather than chmod-ing after every `npm ci`.

Seen 2026-09-02 on an isolated rig whose `npm install` ran under a script sandbox.

---

### SSH passphrase prompt leaks into streamed terminal output *(macOS)*

**When:** A session is started on a Mac where the SSH agent is not running or the key is not loaded into it. The PTY output contains `Enter passphrase for key '/Users/<you>/.ssh/id_ed25519':` which is streamed verbatim to WebSocket clients — visible in the tb-mobile terminal view mid-conversation.

**What it looks like:** The mobile app shows the session as `Running` with a normal prompt count, but the terminal output contains:

```
Enter passphrase for key '/Users/ronenmars/.ssh/id_ed25519':
  Sonnet 4.6 | ~/Desktop/dev/ai-tools/tb-mobile  fix/ship-branch-sync-check ...
```

**Cause:** tb-streamer streams raw PTY bytes to all WebSocket subscribers without filtering for interactive prompts. When `SSH_AUTH_SOCK` is absent or points to a dead socket, SSH falls back to prompting the PTY directly. The PTY captures the prompt and it becomes part of the output stream.

Common root causes:
- `~/.ssh/config` has `IdentityAgent` pointing at a 1Password socket (`~/Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock`) that no longer exists.
- The macOS SSH agent (`com.openssh.ssh-agent`) is running but `SSH_AUTH_SOCK` is not exported into the PTY's environment (set in the launchd plist or shell but not inherited by the PTY subprocess).
- The key has never been added to the Keychain, so the agent starts empty after every reboot.

**Fix:**

1. Replace the 1Password `IdentityAgent` in `~/.ssh/config` with native macOS keychain settings:

```
Host *
  UseKeychain yes
  AddKeysToAgent yes
  IdentityFile ~/.ssh/id_ed25519
```

2. Add the key to Keychain (one-time, prompts for passphrase once):

```sh
eval "$(ssh-agent -s)"
ssh-add --apple-use-keychain ~/.ssh/id_ed25519
```

3. Ensure the agent starts in every new shell (add to `~/.zshrc` or equivalent):

```sh
if ! ssh-add -l &>/dev/null; then
  eval "$(ssh-agent -s)" &>/dev/null
fi
```

After this, `SSH_AUTH_SOCK` resolves correctly in PTY subprocesses and the passphrase prompt never appears.

**Note:** tb-streamer does not filter PTY output for interactive prompts by design — the terminal view is meant to be a faithful mirror of what would appear in a local terminal. The fix is always on the SSH agent side, not in the streaming layer.

**Related entry in tb-mobile:** see "SSH passphrase prompt appears mid-conversation in the terminal view" in `docs/troubleshooting.md`.

---

## Native module / Node.js version mismatch

### `better-sqlite3` compiled against wrong Node ABI — cache fails to open, `/api/conversations/count` returns 500

**When:** After upgrading Node.js (e.g. via Homebrew), the prod service starts but the SQLite cache never opens. Every call to `/api/conversations/count`, `/project-chats`, or `/api/conversations` returns 500. Mobile shows "Couldn't refresh sessions from \<server name\>".

**Symptom in `~/.threadbase/logs/stderr.log`:**
```
ConversationCache failed to open (running without cache): The module
'/Users/<you>/.threadbase/releases/node_modules/better-sqlite3/build/Release/better_sqlite3.node'
was compiled against a different Node.js version using
NODE_MODULE_VERSION 137. This version of Node.js requires
NODE_MODULE_VERSION 147. Please try re-compiling or re-installing
the module (for instance, using `npm rebuild` or `npm install`).
```

**Cause:** `better-sqlite3` is a native Node addon. The deployed release in `~/.threadbase/releases/` bundles a prebuilt binary compiled for a specific Node ABI. When the Node.js version used by launchd (set via `ProgramArguments` in the plist) changes — typically because Homebrew upgraded Node — the ABI no longer matches and the module refuses to load.

**Critical detail:** launchd runs the binary specified in the plist (`/opt/homebrew/bin/node`), which may differ from the `node` on your interactive shell `$PATH` (e.g. nvm-managed). Rebuilding with the wrong Node silently fixes nothing.

**Fix:**

1. Identify the Node binary launchd uses:
```sh
grep -A2 'ProgramArguments' ~/Library/LaunchAgents/com.ronen.threadbase.plist | grep node
# e.g. /opt/homebrew/bin/node
```

2. Rebuild `better-sqlite3` using **that exact Node** (via its paired `npm`):
```sh
cd ~/.threadbase/releases
/opt/homebrew/bin/npm rebuild better-sqlite3
```

3. Restart the prod service:
```sh
tb-streamer service restart
```

4. Verify the cache is working:
```sh
curl -s -H "Authorization: Bearer <api_key>" http://localhost:8766/api/conversations/count
# should return {"total":<N>}, not a 500 or module error
```

**Note:** This needs to be repeated any time Homebrew upgrades the Node formula (`brew upgrade node`). The auto-updater does not currently rebuild native addons after a Node upgrade — that is a known gap.

---

## Windows: deploy script and auto-updater conflict on `launch.cmd` entry point

**When:** On Windows, after running `npm run deploy:windows` following a previous auto-update (or vice versa), the streamer fails to start and the healthcheck times out.

**Cause:** The two update paths write to different entry points and do not stay in sync:

| Path | What it writes | What `launch.cmd` should use |
|---|---|---|
| `scripts/deploy.ps1` | `~/.threadbase/cli.js` (copies built `dist/cli.cjs` directly) | `cli.js` |
| Auto-updater (`update` command) | `~/.threadbase/current/dist/cli.cjs` (extracts tarball into `current/`) | `current\dist\cli.cjs` |

After a local deploy, `launch.cmd` points to `cli.js`. After an auto-update, `current/` holds the new binary but `cli.js` is stale. After a local deploy following an auto-update, `cli.js` is updated but `launch.cmd` may still point to `current\dist\cli.cjs`.

**Fix (permanent — v1.18.3+):** `swapCurrent()` now syncs `cli.js` after every auto-update swap on all platforms — Windows copies the file, macOS/Linux atomically repoints the symlink. The service entry point (`launch.cmd` / launchd plist / systemd unit) always resolves to the correct binary via `cli.js`.

**Manual fix (before v1.18.3 or when the service won't start):**

1. Check which path `launch.cmd` currently uses:
```cmd
type %USERPROFILE%\.threadbase\launch.cmd
```

2. If it points to `current\dist\cli.cjs` but `cli.js` was just updated by the deploy script, change it back:
```powershell
(Get-Content "$env:USERPROFILE\.threadbase\launch.cmd") `
  -replace 'current\dist\cli\.cjs', 'cli.js' |
  Set-Content "$env:USERPROFILE\.threadbase\launch.cmd"
```

3. Restart the task:
```powershell
Stop-ScheduledTask -TaskName 'Threadbase'
$p = Get-NetTCPConnection -LocalPort 8766 -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty OwningProcess
if ($p) { Stop-Process -Id $p -Force }
Start-ScheduledTask -TaskName 'Threadbase'
```

**Note:** After any auto-update, also run `npm rebuild` in `~/.threadbase/current/` if the Node.js version on the machine differs from the one the release was compiled for — see the `better-sqlite3` Node ABI mismatch section above.

---

## `npm run build` fails DTS step with `TS5101: Option 'baseUrl' is deprecated`

**When:** The `build` job (CI or local) fails only at the `DTS Build` step with:

```
error TS5101: Option 'baseUrl' is deprecated and will stop functioning in TypeScript 7.0. Specify compilerOption '"ignoreDeprecations": "6.0"' to silence this error.
```

The ESM/CJS bundles build fine — only declaration generation fails.

**Cause (historical, TypeScript 6.0):** the deprecated `baseUrl` was **not** in our tsconfig — tsup's DTS worker injected `baseUrl` internally when generating declarations, and TypeScript 6.0 flagged that injected option. `"ignoreDeprecations": "6.0"` in `tsconfig.json` was the only way to silence it, so removing it broke the build (which is what closed PR #152 did).

**Resolved on TypeScript 7.0.** Declarations no longer come from tsup — `tsup.config.ts` sets `dts: false` and the build runs a separate `tsc -p tsconfig.build.json` pass — so nothing injects `baseUrl` any more. TS 7 also dropped the `"6.0"` value, and an editor language service on TS 7 reports `Invalid value for --ignoreDeprecations` on it (the `tsc` CLI accepts it silently, so the build never flagged it). The option is therefore **removed** from `tsconfig.json`; do not re-add it.

**If `TS5101` ever returns:** find what re-introduced `baseUrl` — a tool-injected compiler option, not our tsconfig — rather than adding `ignoreDeprecations` back.

---

## Host machine grinds to a halt, PowerShell windows flash every few seconds

**When:** A Windows machine that has ever run this project under PM2 (not this repo's own Task Scheduler-based deploy) becomes severely slow — high CPU/disk I/O, Defender constantly scanning, and a console/PowerShell window briefly flashing every second or so.

**Cause:** Not a bug in this repo. On one dev machine, a PM2 process named `threadbase-streamer` was pointed at a **stale global npm install under the old, pre-rename package scope** — `C:\Program Files\nodejs\node_modules\@threadbase\streamer\dist\cli.cjs` (note: no `-sh`). That scope never held a working install (its `node_modules` had gone missing, and `@threadbase/streamer` 404s on the public npm registry — this repo has only ever published as `@threadbase-sh/streamer`). Every PM2 launch attempt hit `MODULE_NOT_FOUND` and crashed instantly; PM2's default restart-on-crash has no backoff, so it respawned as fast as it could crash — **22,832,283 restarts** over ~2.5 months (`pm2 describe threadbase-streamer` showed the counter; `pm2 list` showed status `stopped` because it had exceeded PM2's internal crash-loop detection).

Two side effects compounded the damage:
- The per-app error log (`~/.pm2/logs/threadbase-streamer-error.log`) grew to **18.8 GB** — the same `MODULE_NOT_FOUND` stack trace written millions of times.
- The **PM2 daemon's own log** (`~/.pm2/pm2.log`, separate from the per-app log) grew to **9 GB** over the same period, mirroring every `starting → online → exited` cycle. This is easy to miss if you only clean up the per-app log.

This PM2-managed install is entirely separate from this repo's supported deploy/update path: production instances on Windows run via **Task Scheduler** (`Threadbase` + `Threadbase-Updater` tasks, see "Prod/dev coordination" in `CLAUDE.md`), pointing at `~/.threadbase/cli.js`. That path was healthy the whole time — the hourly `Threadbase-Updater` task only touches `~/.threadbase/`, never `Program Files\nodejs\node_modules`. The auto-updater did not cause and could not have caught this.

**Fix (host-side, once per affected machine):**
```powershell
pm2 stop threadbase-streamer; pm2 delete threadbase-streamer
pm2 save --force                                          # persist the now-empty process list so it doesn't resurrect on next login
Remove-Item 'C:\Users\<user>\.pm2\logs\threadbase-streamer-error.log' -Force
Remove-Item 'C:\Users\<user>\.pm2\pm2.log' -Force          # don't forget the daemon log, not just the per-app one
Remove-Item 'C:\Program Files\nodejs\node_modules\@threadbase' -Recurse -Force   # empty leftover scope dir, if present
```

Check `pm2 list` and `Get-CimInstance Win32_StartupCommand | Where-Object Command -match 'pm2'` afterward — PM2 itself (via `pm2-windows-startup`) still resurrects on login, it will just start with zero registered processes.

**Prevention:** This repo does not use PM2 anywhere in its build, deploy, or update tooling, and should not gain a dependency on it. If you ever do supervise a Threadbase process with PM2 for local experimentation, always set crash-loop protection so a bad start fails loud instead of eating the disk:
```js
{ max_restarts: 10, min_uptime: 5000, restart_delay: 2000 }
```
and install `pm2-logrotate` so no single log can grow unbounded.

## `~/.threadbase/logs/stdout.log` grows to hundreds of MB with no rotation

**When:** The supervised streamer's `stdout.log` reaches hundreds of megabytes. There are no archived `.0.gz` siblings, no `logrotate` or `newsyslog.d` entry, and nothing in the launchd plist bounds it. One measured instance hit **261 MB** (with a 17 MB `stderr.log`) between deploys.

**Cause — two independent problems.**

*Volume.* `src/logger.ts` used to default every call to `dest: "both"`, writing each line twice: once as pino JSON and once as an unstructured `console` line. Worse, the `console` half checked no level, so it printed `debug` calls that pino had already filtered out. In a 50k-line sample the split was 18,001 structured pino lines against 20,387 console duplicates — two fifths of the file. The single loudest line was `"Scanner invalidated by directory event"`, a `debug` call that fired once per JSONL write (11,570 times), which meant an active Claude session was the log's own biggest producer and no setting could quiet it.

*No bound.* Nothing ever truncated the file.

**Fix (shipped).** `defaultDest()` now picks by `process.stdout.isTTY`: `pino` under a supervisor (launchd, systemd, Task Scheduler, Docker — fd 1 is a file or pipe), `console` at a human terminal. An explicit `dest` still wins, which is what the CLI's user-facing output (banners, QR, `prod doctor`) passes, and what the high-frequency query-timing lines pass. Under a supervisor, debug lines are filtered by `LOG_LEVEL`. At a TTY they are not — see the next section. `truncateOversizedLogs()` (`src/lifecycle/log-cap.ts`) empties either log above 32 MB, at boot, on a `--prod` invocation only.

*Separately, same log:* those request lines also printed `→ 597`, the `ALREADY_HANDLED` sentinel that routes past Hono's response piping rather than a real HTTP status — 96% of lines, so the log could not tell a 200 from a 500 on any direct-write route. Fixed by the query-timing work, which reads the status off the Node response the handler actually wrote to.

**Why rotation is not the fix here.** The supervisor holds the descriptor via `StandardOutPath`/`StandardErrorPath`. Renaming or unlinking the file leaves the daemon writing to an unlinked inode nobody can read while the visible file stays frozen at zero bytes — so log rotation *by rename*, which is what `newsyslog` and `logrotate` do by default, silently breaks logging instead of bounding it. Only truncation-in-place preserves the inode.

**Why the cap runs at boot and only under `--prod`.** `truncate(2)` resets the inode size but not any open writer's seek offset, so emptying a live daemon's log leaves its next write landing at the old offset with the kernel filling `0..N` with NULs — the sparse-log symptom fixed by [#259](https://github.com/RonenMars/threadbase-streamer/pull/259). At boot the process has written nothing, so its own fd is still at 0 and no gap can form. An ad-hoc `serve` logs to its terminal, so truncating prod's file from one would both destroy history and race the live daemon's offset.

**Manual escape hatch:** `tb-streamer service logs --clear` truncates both files in place and kickstarts so the descriptors reopen at 0.

**Known ceiling:** the cap bounds growth *across restarts only*. An instance running for months without one still grows unbounded. If that becomes real, move the same truncate-in-place call onto an interval. A pino transport that owns its own file does not replace this on its own — real stdout (uncaught stack traces, node warnings, PTY noise) still lands in the supervisor-held file.

## Interactive `serve` floods with `Scanner invalidated by directory event`

**When:** An ad-hoc `node dist/cli.cjs serve --port 8766 --verbose --prod` (or the same without `--verbose`) prints `Scanner invalidated by directory event: <path>.jsonl` in a tight loop. A handful of transcripts under `~/.claude/projects` (and the Codex equivalent) repeat; it is not a walk of the whole corpus. The same terminal often also repeats `[codex.ready_fallback] … busy=true`.

**Cause — the events are real; the terminal is over-reporting them.**

The conversation directory watcher fires `onConversationChanged` on every JSONL append (`src/server-wiring.ts`). That callback pokes or attaches the live tail, records the path, and trailing-debounces a scanner-stale flag (`THREADBASE_DIR_SCAN_DEBOUNCE_MS`, default 1 s). It does **not** drop the cache row: `invalidateByFilePath(..., { skipIfTailed: true })` is upsert-or-leave. The log wording is leftover — `event: cache.directory_change` means “this file changed,” not a full rescan per line.

Those writes come from live Claude/Codex turns (including other tools on the same machine). One hot transcript can emit the line many times per second.

The reason an interactive serve *shows* every one of them: `defaultDest()` is `console` when stdout is a TTY, and the console half of `emit()` does not consult `LOG_LEVEL`. So `debug()` prints at a human terminal even when pino is at `info`. `--verbose` does not control this line (it only adds browse-root / public-URL info). `--prod` does not either. The supervised-log fix in the previous section only silences the line when fd 1 is a pipe or file.

**Not a cache thrash.** A burst of directory events collapses into one stale-flag flip after the quiet period. The process is doing the designed per-write poke.

**Workaround:** treat the line as expected on a TTY while sessions are writing. To hide it, run under a supervisor (or otherwise with stdout not a TTY) at default `LOG_LEVEL=info`. Setting `LOG_LEVEL=info` on an interactive terminal does not help today.

**The other repeating line.** `[codex.ready_fallback]` is independent. Codex’s 8 s boot timer (`CODEX_READY_FALLBACK_MS`) re-arms while the screen is still busy (`Starting` / `Working` / MCP load). That one is `info`, so it shows even without the debug hole.

## `EMFILE: too many open files` from unrelated code paths, or `watcher.limit_exhausted` in the log

**When:** A supervised streamer on a machine with a populated `~/.claude` fails in `fs` calls that have nothing to do with each other — a PTY spawn, a cache write, a migration — with `EMFILE` or `ENOSPC`. Nothing in the message mentions conversations or watchers. A `watcher.limit_exhausted` line may appear if the watcher is what trips first. On the phone this often looks like "unreachable" while `GET /healthz` (local and through the tunnel) still returns 200: sealed REST/WS time out, then `E2EE_TRANSIENT` / `E2EE_SEQUENCE_VIOLATION` / `POST /api/e2ee/open → 429` as the client retries.

**Cause — two different ceilings, same symptom.** `ConversationWatcher.watchDirectory()` costs one OS watch handle *per watched file* under the root, not one per directory — chokidar recurses, and the per-file `change` events are what the tail self-heal and external-tail attach depend on. So the process holds roughly one open descriptor per watched path on the box. That tracks the corpus on disk, not live sessions, so it grows with history and never with load. **macOS no longer does this since #1103** — it opens one recursive `fs.watch` per root (`recursiveJsonlWatch.ts`), so the descriptor count below is what a pre-#1103 macOS box or a Linux/Windows box shows.

1. **`RLIMIT_NOFILE` (process soft open-file limit).** Nothing asked the OS for room. **Node does not raise `RLIMIT_NOFILE` for itself** — a reasonable thing to assume it does, and it does not. `launchctl limit maxfiles` hands new launchd jobs a **256 soft** limit by default, and Node was measured hitting `EMFILE` at **249** open fds under a forced `ulimit -n 256`. Against a multi-thousand-fd steady state that is roughly 8× short, so the process is broken from its first boot rather than degrading later. A development machine usually will not show this: a launchd domain that inherited an unlimited soft limit passes it down, leaving the effective ceiling at `kern.maxfilesperproc` (122880 here). That is inheritance, not anything the deploy asked for, which is why the failure only appears on other people's machines.

2. **macOS `fs.watch` / FSEvents ceiling (~4096), independent of RLIMIT_NOFILE.** Measured 2026-10-24 on a box whose plist already had `SoftResourceLimits.NumberOfFiles = 65536` and whose process soft maxfiles was 65536: ~5640 open REG fds under the conversation roots, of which ~2660 were non-`.jsonl` sidecars (`.json`/`.txt`/`.md`/`.zst`/`.DS_Store`, …). `watcher.error` flooded with `EMFILE: too many open files, watch` and mobile sealed requests timed out for tens of seconds. Raising SoftResourceLimits further does **not** move this wall — Node's `fs.watch` on Darwin fails around the 4097th watcher even with headroom on `RLIMIT_NOFILE` (see nodejs/node#43267).

**Fix (shipped) — RLIMIT.** Both service definitions set the limit explicitly: `SoftResourceLimits`/`NumberOfFiles` in the launchd plist (`scripts/deploy.sh`) at **65536**, and `LimitNOFILE=` in the systemd unit (`scripts/deploy-linux.sh`) at **16384**. `ensure_plist_healthy()` rewrites and re-bootstraps any existing plist that predates the key or still carries the old 16384 cap, so installs from before this change pick it up on the next deploy. Not "unlimited": a real number is what makes a runaway show up as a failure instead of as swap pressure.

**Fix (shipped) — macOS FSEvents.** Directory watches ignore every non-`.jsonl` *file* (directories stay watched so new transcripts still fire `add`). That drops the sidecar handles that were pushing past ~4096 while keeping live discovery for real conversations. After deploy, confirm with `lsof -p $(pgrep -f 'cli.js serve') | rg -c '\.jsonl$'` staying under ~4000 and no new `watcher.limit_exhausted` / `EMFILE: …, watch` lines after boot.

**Linux needs a second, separate knob.** `LimitNOFILE` does **not** cover inotify. The watch handles are billed against the per-user `fs.inotify.max_user_watches`, which can be as low as 8192 and is shared with every other watcher the user runs — editors, language servers, other agents. A multi-thousand-file corpus already sits at a large fraction of that on its own. Raising the fd limit alone on Linux looks like a fix and is not one:

```sh
# check
sysctl fs.inotify.max_user_watches
# raise persistently
echo 'fs.inotify.max_user_watches=65536' | sudo tee /etc/sysctl.d/60-threadbase.conf
sudo sysctl --system
```

**Why there is no boot-time self-check.** Reading the process's own limit cannot be done truthfully across platforms for a price worth paying: `process.report.getReport().header` carries no `rlimit` on darwin, and shelling out to `ulimit -n` reports the *shell's* limit rather than the running process's. A check that is right on Linux and blind on macOS reads as coverage without being coverage. Setting the limit in the service definition needs no detection at all, which is why it is the fix for ceiling (1); ceiling (2) is addressed by not watching non-transcript files.

## Push health says `healthy` and `Last success` advances, but no notification appears on the phone

**When:** A send reports `{"attempted":1,"succeeded":1,"retired":0}`, the mobile Notification-health screen shows **Healthy / Recent deliveries succeeded** with a fresh `Last success` timestamp, and nothing arrives on the Lock Screen. Every layer the streamer can see says the push worked.

**Cause.** A ticket of `status: "ok"` means *Expo accepted the message*, not *iOS drew it*.
Everything past the relay is APNs and the device, and none of it reports back on the send call.
So a phone with notifications denied for the app, a Focus mode filtering it, or a delivery APNs dropped looks like a delivered notification at send time.

Observed 2026-08-11: three consecutive sends returned `ok` and advanced `last_success_at` while the app's iOS notification permission was off.
Granting the permission made the fourth one appear, with no change to the server.

**What the streamer does now (#543).**
The send call no longer advances `last_success_at`.
It saves the ticket id in `push_receipts`, and about 15 minutes later `ExpoReceiptPoller` asks Expo for the receipt and records the real outcome through the same `recordSuccess` / `recordFailure` / `revoke` paths.
So `healthy` and a fresh `Last success` now mean Expo reported the push delivered to APNs or FCM, and a token that died after acceptance shows `DeviceNotRegistered` and is evicted.
Immediately after a send the token still reads `never-delivered` (or its previous state) for about 15 minutes; that is the receipt not being due yet, not a failure.
The poller logs `push.receipts_polled` with counts only (`polled`, `delivered`, `failed`, `retired`, `pending`, `purged`), and `push.receipts_poll_failed` when a request fails, in which case the rows are kept for the next minute.

**What a receipt still cannot tell you.**
A receipt says the push reached APNs or FCM, not that the user saw it, so a notification suppressed on the device is still reported as delivered.
Check, in this order:

1. **iOS notification permission for the app** — Settings → Threadbase → Notifications. This is the one that produces a perfectly healthy server-side record with nothing on screen.
2. **Focus / Do Not Disturb**, including a schedule that is active without being obvious. The app's own quiet-hours setting is separate and is reported on the health screen.
3. **Token freshness after a permission change** — iOS can issue a different APNs device token once the permission state changes, so tap **Re-register** on the health screen and send again.
4. **Build vs. Expo credentials** — a development build's token does not route through a production Expo project's credentials, or vice versa.

## A deploy runs green but ships a dependency a version behind `package.json`

**When:** `npm run deploy` exits 0, the healthcheck passes, and `/healthz` reports a version string matching `HEAD` — yet the running build behaves like an older release. Nothing errors, nothing warns, and the release filename looks right. The only symptom is behaviour that a merged fix was supposed to have changed.

**Cause.** Three ordinary facts compose into a silent failure. A `git pull`/`merge` does **not** refresh `node_modules`, so a commit that changes `package.json` leaves the old package on disk. tsup bundles dependencies *inline* into `dist/cli.cjs`, so the build embeds whatever is installed rather than what the lockfile pins. And the release filename is derived from the **commit sha** (`releases/cli.<sha>.cjs`), so redeploying the same commit produces an identically-named artifact whose contents differ — filename, version string and healthcheck all stay truthful-looking while the bundle is a version behind. Neither `scripts/deploy.sh` nor `scripts/deploy.ps1` installs dependencies; both assume `node_modules` is already correct, and `deploy.ps1` additionally *copies* `node_modules\node-pty` into the install dir.

Observed on both platforms on 2026-09-09, after `@threadbase-sh/scanner` was raised to `^0.16.0`. On macOS the active `releases/cli.5fc73102.cjs` contained `includes("/subagents/")` — the 0.15.x path check — while `package.json` declared `^0.16.0`; `npm ls --depth=0` had been reporting `invalid: "^0.16.0" from the root project`. On Windows the mechanism was visible in byte sizes: the deployed `cli.js` was 8 744 434 bytes, byte-identical to `cli.2177f5b.cjs` from an earlier deploy, against 8 747 474 after resyncing — `5fc7310` being a docs-only revert, its bundle should have matched `2177f5b` exactly, and did, because both were built from scanner 0.15.x.

**Fix.** Resync before deploying, and verify the artifact rather than the exit code:

```sh
npm ls --depth=0                 # an `invalid: "<range>" from the root project` line means stale
npm ci                           # NOT npm install — see below
npm run deploy                   # deploy:linux / deploy:windows
```

Use `npm ci`, not `npm install`. `npm install` may rewrite `package-lock.json` to satisfy a range, which dirties the tree; the deploy scripts refuse to run on a dirty tree, and the obvious workaround (`--force` / `-Force`) also skips lint and tests. `npm ci` installs the lockfile exactly and removes `node_modules` first, so a native module built for another Node cannot survive.

**Verify the shipped bundle, not the deploy's exit code.** Because the artifact name is sha-derived, an unchanged filename proves nothing about its contents. Grep the active release for a marker that exists only in the version you expect — for the 0.16.0 example, `parentSessionUuid` is present and `includes("/subagents/")` is absent:

```sh
R=~/.threadbase/cli.js                       # macOS/Linux: a symlink into releases/
grep -c 'parentSessionUuid' "$R"             # expect > 0
grep -c 'includes("/subagents/")' "$R"       # expect 0
```

```powershell
$cli = Join-Path $env:USERPROFILE '.threadbase\cli.js'   # Windows: a real file at the install root
Select-String -Path $cli -Pattern 'parentSessionUuid' -Quiet          # expect True
Select-String -Path $cli -Pattern 'includes\("/subagents/"\)' -Quiet  # expect False
```

Comparing byte sizes against the previous `releases/cli.<sha>.cjs` works too, and is what made the mechanism obvious on Windows.

**A blocked install script is not evidence either way.** npm reports `install-scripts` blocked for `better-sqlite3`, `esbuild`, `fsevents` and `protobufjs` on these machines; that is normal and says nothing about whether the native binding works, and looking for `build/Release/*.node` is the wrong test. Load the module instead — `node -e "const d=require('better-sqlite3');const db=new d(':memory:');db.exec('create table t(x)');console.log('ok')"` and `node -e "console.log(typeof require('node-pty').spawn)"`. On Windows a broken `node-pty` is worth ruling out before deploying, because `deploy.ps1` copies it into the install dir and the failure surfaces later as sessions that exit in milliseconds with a blank terminal rather than as a deploy error.

## A cache-integrity alert resolved with `ignore` leaves the row listed, and can never be re-raised

**When:** A `cacheAlert` on `/healthz` is resolved with `action: "ignore"`. The alert clears and `/api/cache/alert` returns `pending: null` — but a conversation whose JSONL no longer exists is still listed by `GET /api/conversations` and still opens in the app, and no later sweep ever reports it again.

**Cause.** That is `ignore` working as designed, and it is a one-way door. It adds the individual ids to `ignoredIds` and deliberately keeps the rows (`cacheIntegrityMonitor.ts`, `case "ignore"`), and `runDetection` filters `ignoredIds` out of the missing set on every sweep, so an ignored id cannot resurface. `loadAlertState()` runs **once, in the constructor**, so editing `~/.threadbase/cache-alert.json` by hand has no effect until the process restarts. Separately, a row whose file is gone is not inert: `api/handlers/conversations.handlers.ts` falls back to the cached tail exactly when the scanner cannot find the file, so the conversation stays listed and readable.

**Choosing the action.** The decision is *keep or drop*, and it is only cheap while the alert is still pending:

| Action | Effect | Use when |
|---|---|---|
| `ignore` | Keeps the rows; silences the alert permanently for those ids | The rows are worth keeping **forever** |
| `prune_selected` | Drops only the ids you name (requires a non-empty `ids`) | A specific ghost — immune to another row going missing between your read and your resolve |
| `prune_all` | Re-verifies each entry against disk, then drops everything still missing in the pending set | Every entry is residue |
| `reset_rescan` | Backs up and rebuilds the whole cache | Genuine large-scale drift — disproportionate for a handful of rows |

`prune_all` acts strictly on `pending.missing`, which detection has already filtered against `ignoredIds`, so previously-ignored rows are structurally unreachable by it.

**Two causes of missing-file rows, which want opposite answers.** Conversations aged out by Claude Code's own retention (`cleanupPeriodDays`, default 30) are real history and should be **ignored**, not pruned: their tails still render, though truncated — measured 7 cached messages against originals of 17, 31 and 51. Test residue should be **pruned**: before PR #834 the watch-for-jsonl tests wrote fixtures into the real `~/.claude/projects/`, the running streamer's watcher indexed them, and teardown deleted the files — leaving rows with synthetic ids (`aaaabbbb-…`), `hello` titles and mktemp-suffixed project directories. Read `~/.threadbase/cache-alert.json` and classify each entry before choosing.

**If you already ignored a row you meant to drop**, there are only two exits, both worse than deciding at the time. Restarting the service reloads `ignoredIds`, but kills every live PTY. Otherwise delete the row directly — the cache is rebuildable, so this is safe, but back it up first:

```sh
DB=~/.threadbase/cache/cache.db
sqlite3 "$DB" ".backup '/tmp/cache-before-prune.db'"
sqlite3 "$DB" "delete from conversation_tail where conversation_id='<id>'; delete from conversation_meta where id='<id>';"
```

The list endpoint queries SQLite directly, so the row disappears immediately without a restart; the only residue is a dead entry in the in-memory `fileIndex`, which matters solely if that exact path ever returns.

## A `@types/node` bump fails `Lint` and `Build` with `TS2305: … has no exported member`

**When:** A dependabot `@types/node` bump goes red on exactly two jobs, `Lint` and `Build`, with an identical message on both and nothing wrong at runtime:

```
src/services/host-pressure/hostPressure.ts(3,15): error TS2305:
Module '"perf_hooks"' has no exported member 'IntervalHistogram'.
```

Observed 2026-09-11 on [#853](https://github.com/RonenMars/threadbase-streamer/pull/853), `@types/node` 26.4.0 → 26.5.0.

**Cause.** `@types/node` renames interfaces between minor versions without a deprecation window.
26.5.0 renamed the `perf_hooks` event-loop-delay histogram `IntervalHistogram` → `ELDHistogram`, and the two versions share **neither** name — 26.4.0 declares only the old one, 26.5.0 only the new one.
So any `import { type IntervalHistogram }` compiles against exactly one side of the bump.
This is a *type-only* break: nothing is wrong with the code, no runtime behaviour changes, and the only symptom is `tsc` refusing the name.

**Fix — derive the type from the value, do not rename it.**
Swapping `IntervalHistogram` for `ELDHistogram` moves the breakage to the other side of the bump rather than removing it, and leaves the identical trap for the next rename.
Derive it from the function that produces it instead ([#874](https://github.com/RonenMars/threadbase-streamer/pull/874)):

```ts
// not: import { type IntervalHistogram, monitorEventLoopDelay } from "perf_hooks";
import { monitorEventLoopDelay } from "perf_hooks";

type EventLoopHistogram = ReturnType<typeof monitorEventLoopDelay>;
```

`ReturnType` resolves to whatever the installed `@types/node` calls it, so no future rename can break it.

**The general rule.** A type imported *by name* from a `@types/*` package is a version coupling; a type *derived from a value* is not.
Prefer `ReturnType<typeof fn>`, `Parameters<typeof fn>`, `InstanceType<typeof C>` and `Awaited<…>` over importing a library's interface name, whenever the name exists only to annotate something that library already returns.
This costs one line and removes a whole class of bump failures.

**Verify against both versions before merging.** The fix is worthless if it only compiles against the version you happen to have installed:

```sh
npx tsc --noEmit -p tsconfig.json --pretty false          # current pin
npm install --no-save @types/node@<new>                   # the bump
npx tsc --noEmit -p tsconfig.json --pretty false          # must also pass
npm ci                                                    # restore the pin
```

Confirm it is a real fix by reverting the change under the *new* types and watching the original `TS2305` come back.
A type fix that passes both ways proves nothing.

**Sequencing.** The code fix and the bump cannot land in one step unless you push onto dependabot's branch.
Land the derived-type fix on `main` first (it compiles against the *current* pin, which is the point), then rebase the dependabot PR — it goes green on its own.

## A major test-runner bump passes every check and still is not fully proven

**When:** A dependabot major bump of `vitest` (or any test runner) comes back green on all checks, including both `Test` jobs and both `Smoke` jobs, and there is a temptation to treat that as a clean bill of health.

`vitest` 4.1.11 → **5.0.0** landed this way on 2026-09-12 ([#855](https://github.com/RonenMars/threadbase-streamer/pull/855)), green across two independent CI cycles.

**Cause.** CI runs the suite *under* the new runner, so a green suite is genuinely strong evidence — much stronger than for an ordinary library bump, because the bump largely tests itself.
But it only covers what the suite exercises.
A major can still change config resolution, reporter output, worker pooling, default timeouts, coverage thresholds or globals handling, and none of those necessarily fails a passing assertion.
The failure mode is not a red build later; it is output that looks subtly wrong, or a suite that starts behaving differently under load, with no version change in sight to blame.

**Fix / what to do about it.**

- After a major runner bump, **suspect the runner first** when local test output turns odd — reporters, config resolution, worker pooling, timeouts — rather than bisecting product code.
- `npx vitest --version` confirms which runner actually ran; the banner in any `vitest run` output prints it too (`RUN v5.0.0 …`).
- Do not read a green suite as covering the runner's *own* configuration surface. `vitest.config.*` and `__tests__/setup*` are the places a major bump changes meaning silently.
- The load-sensitive suites documented above still need their isolation re-run before a failure is called real; a runner bump changes scheduling, so it can move which suites are load-sensitive.

**The general rule.** For a dev-dependency major, "CI is green" answers *did the suite still pass*, not *does the tool still mean the same thing*.
Merge it if green, then keep the version in mind for the next unexplained tooling symptom instead of treating the bump as settled history.

## `cache clear` leaves a second index behind — conversations you never had, or ghosts in an integrity alert

**Symptom:** you run `tb-streamer cache clear`, restart, and the rebuilt cache is not the clean slate you asked for.
Conversations appear that exist nowhere in `~/.claude` or `~/.codex` — test-shaped ids, or transcripts deleted months ago — and a cache-integrity alert fires listing them as missing files.
Measured on this machine 2026-09-11: a wipe-and-rescan produced 7 such rows within seconds, each with `mtime_ms` NULL while genuine rows carried real mtimes, which is the tell that they were *imported* rather than read off disk.

**Cause: there are two indexes, and `cache clear` only deletes one.**

| Store | Path | Cleared by `cache clear` | Read by the server |
|---|---|---|---|
| Conversation cache | `~/.threadbase/cache/cache.db` (+`-wal`/`-shm`) | yes | yes |
| Scanner persistent index | `~/.config/threadbase-scanner/index.db` | **no** | **no** |

The scanner's index lives outside `~/.threadbase` entirely, so nothing in the streamer's own config directory hints that it exists.
Before [#879](https://github.com/RonenMars/threadbase-streamer/pull/879) a cold-start scan fell through to the scanner's *persistent* default when there was no stat cache to hand — and an empty cache is exactly the no-stat-cache case — so the rescan imported that index's stale rows into the fresh `cache.db` ([#876](https://github.com/RonenMars/threadbase-streamer/issues/876)).
Those rows point at files that are long gone, which is what raises the ghost alert.

**Fix.**

- **Upgrade.** From 1.90.4 onward `ScannerManager.get()`, the `rescanForRefresh` shadow and the boot warm-up all construct with `{ persistent: false }`, so a cold scan can no longer import from the index.
- **If residue is already in the cache**, it clears itself: the startup ghost prune removes rows whose file is gone, once no integrity alert is pending (a pending alert freezes the prune by design — resolve it first, see the `ignore` entry above).
- **To clear the index itself**, delete it. It is derived data and **nothing the server serves reads it** — search included (`handleSearch` → `ScannerManager.get()`, which is non-persistent), so deleting it cannot degrade an endpoint.
  The only consumer that *reads* it is the standalone `threadbase-scanner` CLI, and `threadbase-scanner scan` rebuilds it.
  Two single-file parse fallbacks (`conversations.handlers.ts` `coldScanner` / `singleFileScanner`) still construct a bare `newScanner()` when no scanner instance exists yet, so the streamer can still *open* the index on a cold start or mid-rescan — which is why its mtime can move without anything reading a row from it:

```bash
cp ~/.config/threadbase-scanner/index.db{,.bak-$(date -u +%Y%m%dT%H%M%SZ)}   # it is 100+ MB; keep a copy
rm ~/.config/threadbase-scanner/index.db ~/.config/threadbase-scanner/index.db-wal ~/.config/threadbase-scanner/index.db-shm
```

**Why the index accumulates test data.** Before [#837](https://github.com/RonenMars/threadbase-streamer/pull/837) the suite had no HOME sandbox and no scanner-index isolation, so any test building a `ConversationScanner` without pinning `persistent.dbPath` indexed its fixtures into the developer's real index — measured on this machine 2026-09-12: 674 of 2,563 rows were fixtures, and 914 of 1,046 `scanned_dirs` rows pointed at `__tests__/fixtures/…` under various worktrees.
`__tests__/setup/sandbox-home.ts` and `__tests__/setup/isolate-scanner-index.ts` closed that; the newest fixture row on this machine predates them.
So a developer seeing test conversations in `threadbase-scanner` CLI output is looking at history, not a live leak — but the rows persist until the index is cleared, because a vanished fixture directory only marks a row deleted rather than removing it.

## Sessions still listed as live after the pty-host was killed

**Symptom:** with `ptyHost` on, the pty-host process dies (crash, `kill`) while the streamer keeps running. Sessions stay `waiting_input` / attached for minutes, there is no log line, and input goes nowhere.

**Cause:** the runner's mirror of the host's sessions was never cleared on a dropped connection, and nobody was told.

**Fix:** the runner now reports the loss. The streamer logs `pty_host.connection_lost`, drops the sessions from the live store, shows them as resumable stubs carrying `interruptedStatus`, sends the recovery push, and attaches a fresh host. It does not auto-resume them: the machine is up and the cause is unknown, so the user resumes. After a **reboot**, `auto_resume_on_boot` does resume them (the boot token changed), up to `AUTO_RESUME_MAX` (5) within the 15-minute window; the rest are listed and counted in the push.

## Resuming a Cursor session answers 404 `history_file_missing` right after it was stopped

**Symptom:** `POST /api/sessions/resume` for a Cursor session returns 404 `history_file_missing` a few seconds after the session was stopped (the deploy script's resume step is one place it shows). The same request succeeds a little later, and the transcript is on disk the whole time.

**Cause:** a Cursor transcript is named by the bound id (`session.cursor_transcript_bound`, `managed_sessions.bound_conversation_id`), and the bind only marks the scanner stale. The per-file refresh that adds the file to the scanner index and the cache runs afterwards, and a full reconcile can delay it. Until then `resolveConversationTarget` found the file through none of its lookups, and Cursor had no fallback (Codex and Copilot did). In the observed case the 404 came at 19:37:55 UTC and the first refresh of that file at 19:38:15.

**Fix:** `resolveConversationTarget` now looks for `<bound id>/<bound id>.jsonl` under the configured Cursor roots for the workspace the registry (or the live session) recorded, and uses a hit as the history path and working directory. A transcript that is really gone still answers 404. Covered by `__tests__/cursor-resume-history.test.ts`. A restart before the file was ever indexed takes the same lookup on the cold-start path, but no test boots a cold server for it.

## A git worktree shows as a separate project from its main checkout

**Symptom:** the Projects tab lists `Tabby` and `Tabby-ios-audio-session` as two projects, though the second is a `git worktree` of the first.

**Cause:** the cache grouped by exact `project_path` (the session's cwd), and a linked worktree has a different cwd.

**Fix:** migration `036_add_project_root.sql` adds `project_root` and `worktree_path` to `conversation_meta` and `projects`.
`resolveProjectRoot()` reads `<cwd>/.git`: a directory is a main checkout, a file `gitdir: <root>/.git/worktrees/<name>` is a linked worktree of `<root>`, and anything else (a submodule, a missing path) is its own project.
Scan (`upsertFull`), live tail (`backfillSkeletonProject`), project linking and a boot backfill all write the columns, and `GET /api/projects/summary` groups by `COALESCE(project_root, project_path)`.
Known limits: a worktree deleted before it was ever resolved stays its own project (a `.git` that cannot be read leaves the columns NULL and is retried each boot), and a resolved value is never cleared.
Live-session payloads still carry the cwd, so a client that groups running sessions must group by root itself.
