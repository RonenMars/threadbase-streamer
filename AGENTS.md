# Threadbase Streamer — Codex Instructions

Keep this file to repository-specific behavior and safeguards. Use [docs/agents/tooling.md](docs/agents/tooling.md) for optional agent tooling, [docs/troubleshooting.md](docs/troubleshooting.md) for known failures, and the linked guides for procedures.

## Project

`@threadbase/streamer` is a TypeScript library and CLI for PTY session management, WebSocket streaming, and a REST API for Claude Code and Codex conversations.

The layers are core (`src/`), API (`src/api/` plus `src/index.ts`), and CLI (`cli/`). Important invariants:

- Route all session-state mutations through `session-store.ts`.
- SQLite (`conversation-cache.ts`, `db/migrations/`) is primary persistence; Postgres is dormant except for reserved tables and `session_uploads`.
- Canonicalize project paths with `utils/canonicalizeProjectPath.ts` before deduplication.
- Validate HTTP and scanner input at the boundary with `schemas/*.schema.ts`.
- Hono handlers that write through `c.env.outgoing` return `ALREADY_HANDLED` (`Response` status 597) to suppress response piping.

## Commands

- Full verification: `npm run lint && npm test`
- Build: `npm run build`
- Targeted test: `npx vitest run <test-file>`
- Database commands: `npm run migrate`, `npm run migrate:projects`, `npm run db:validate`

Vitest globals are enabled. Every new feature requires tests under `__tests__/`.

## Triage rule: judge a local suite failure by its kind, not its file

On this hardware, load-induced failures are **timeouts**; real regressions are **assertion failures**. Check which you have before spending anything:

```sh
grep -c "timed out" <output>                        # load
grep -cE "AssertionError|toBe|toEqual" <output>     # possibly real
```

All timeouts ⇒ load, not the change. Push and let CI decide — it runs a clean box across Node 20, 22 and 24, and it is the authoritative gate. Any assertion failure ⇒ compare against the base commit in full.

This replaced an enumerated list of "known flaky files", which was already incomplete by three files and drifted every time the box got busier.

## Session and API contracts

- Live statuses are `running`, `waiting_input`, and `idle`. Historical resumable conversations use `on_hold`; mobile treats `idle` and `on_hold` as equivalent.
- A WebSocket disconnect does not arm a hold. Only `hold_session` starts the grace timer; a running turn may defer the hold and must not be cut mid-response. The idle reaper never holds a `running` session.
- Codex resume/fork readiness is authoritative. An active rollout writer returns HTTP 409 with `code: "CONVERSATION_BUSY"` and `reasonCode: "CODEX_SESSION_ACTIVE"`; `force` does not bypass it. Recovery is `POST /api/sessions/:id/fork`. See [docs/compatibility/codex-collision-and-fork.md](docs/compatibility/codex-collision-and-fork.md).
- Under `MULTI_AGENT_FLOW=true`, a start body with `flow` or `definition` makes a Temporal-pipeline session; one with neither is still a PTY session. Preserve 429 `SESSION_BUSY` with `retryAfterMs` and 413 `SESSION_HISTORY_FULL`. See [docs/multi-agent-mode.md](docs/multi-agent-mode.md).

## Session ownership terms

- **External**: a session whose process the streamer discovered but did not spawn (`ownership: "external"`).
  Clients show it read-only and never send input to it.
  The only client actions are rename (`PATCH /api/sessions/:id/name`) and terminate (`POST /api/sessions/:id/terminate`, which SIGTERMs the owner and polls until the pid is gone).
  Adopt (`POST /api/sessions/:id/adopt`) terminates the owner the same way and respawns the conversation under this streamer.
- **Managed**: a session the streamer spawned as a PTY child (`ownership: "managed"`).
  `SessionStore.ownsConversation()` keeps those out of the external list.
- The user-facing word is "External", never "Observed".

## Configuration invariants

- `server.yaml` is not complete runtime configuration. `port:` is ignored; services must pass `--port` explicitly (default `8766`).
- `--prod` on `serve` is process behaviour (skip first-run prompts and prod-takeover), not a separate config. Ad-hoc `tb-streamer serve` and supervised `serve --prod` both read `~/.threadbase/`. `THREADBASE_CONFIG_DIR` redirects that directory for tests; leave it unset. See [docs/guides/prod-dev-lifecycle.md](docs/guides/prod-dev-lifecycle.md).
- Feature flags resolve at boot in this order: `THREADBASE_FEATURE_*` environment variables, `--feature`, `feature_flags` in YAML, registry defaults. YAML and CLI use keys from `FEATURE_FLAGS`, not environment-variable names. See [docs/guides/feature-flags.md](docs/guides/feature-flags.md).
- `permissionMode`, `model`, and `effort` are spawn positionals. If `buildFlagArgs` skips one via `SPAWN_POSITIONAL_FLAG_IDS`, `StreamerServer.spawnFlagOverrides()` must resolve it; otherwise the API becomes a silent no-op.
- `ptyGracePeriodMs: 0` means hold immediately, not never.
- `--no-e2ee` is a `serve` option only: no `server.yaml` key and no environment variable of its own. It folds into the CLI rung, so `THREADBASE_FEATURE_E2EE=1` still wins by the precedence above — that collision is a rollout decision, not a bug to patch locally. It never un-pins a device: a paired device still gets `426` afterwards.
- Encryption and an edge gate do not coexist. A sealed request carries no `Authorization` header, so an interactive Cloudflare Access application in front of the public URL blocks pairing entirely — the request never reaches the origin, and the device blames the server. The `accessProbe` flag (on by default) detects this at boot and warns; never "fix" it by re-adding `Authorization` to sealed requests. See [docs/troubleshooting.md](docs/troubleshooting.md#paired-devices-cannot-pair-or-connect-through-a-hostname-protected-by-access).

## Dependencies and build

- `vendor/menubar` is the **only** git submodule. Build and test never need it: every `ci.yml` and `release.yml` checkout sets `submodules: false`, and only `update-menubar.yml` uses `submodules: recursive`. A fresh checkout runs `npm install` with no submodule init.
- `@threadbase-sh/scanner` and `@threadbase-sh/agent-types` are published **public npm packages** on normal semver ranges — note the `-sh` scope. They are not `file:` deps and not submodules; tsup bundles them inline into `dist/`, so the runtime does not need them installed. Bump by raising the range here and publishing from `tb-scanner` / `threadbase-agent-types`.
- Do not suppress install scripts unless you manually preserve `prepare` (`patch-package`, which also sets `core.hooksPath` to `scripts/git-hooks`) and `postinstall` (the `node-pty` spawn-helper `chmod`).
- **Externals differ per tsup entry.** The library entry (`src/index.ts`) externalizes `node-pty` and `pg`. The CLI entry (`cli/index.ts` and the docker helpers) externalizes `node-pty` and `better-sqlite3` and bundles everything else, including `pg`, because deployed releases have no `node_modules`. Both externals are native modules and must resolve at runtime on the target machine.
- The build copies **three** migration directories into `dist/`: `migrations/` (SQLite cache), `runtime-migrations/` (SQLite session registry), and `pg-migrations/` (Postgres). Both SQLite folders are required at runtime, and a missing `runtime-migrations/` disables session persistence silently while the server keeps serving. Deployment details live in [docs/guides/deploy-internals.md](docs/guides/deploy-internals.md).
- `git pull` does not refresh `node_modules`. A pull that changes `package.json`/`package-lock.json` leaves the old packages on disk, and the build bundles what is installed rather than what the lockfile pins. Check with `npm ls --depth=0` (an `invalid: "<range>" from the root project` line means stale) and resync with `npm ci`.
- Never import a type by name from a `@types/*` package when you can derive it from a value. `@types/node` renames interfaces between minors with no deprecation window (26.5.0: `IntervalHistogram` -> `ELDHistogram`, with neither version declaring both), which fails `Lint` and `Build` on `TS2305` while runtime behaviour is unchanged. Use `ReturnType<typeof fn>` and friends. Land the derived-type fix on `main` first, then rebase the dependabot PR; verify against both the current pin and the bump, and revert under the new types to confirm the error returns. See [docs/troubleshooting.md](docs/troubleshooting.md).
- A green suite does not fully clear a major test-runner bump. `vitest` 5.0.0 landed green on 2026-09-12; CI runs the suite under the new runner, which is strong evidence, but it does not cover config resolution, reporters, worker pooling or default timeouts. After a runner major, suspect the runner first when tooling output turns odd. See [docs/troubleshooting.md](docs/troubleshooting.md).

## Deployment and platform safeguards

- Only one streamer may bind port 8766. Prod/dev takeover uses `~/.threadbase/prod-suspended.json`; bump its `shimVersion` when its shape changes. Keep the macOS `launchd-entry.cjs --prod` invocation and Windows `TASK_NAME` aligned with deploy scripts. Homebrew services also pass `--prod` (`homebrew.mxcl.tb-streamer`). See [docs/guides/prod-dev-lifecycle.md](docs/guides/prod-dev-lifecycle.md).
- macOS launchd plists must include Homebrew paths in `EnvironmentVariables.PATH`; retain the absolute-path fallback in `resolveClaudeExe()`.
- Auto-update must stop the Windows service before replacing `current`, preserve service-label resolution, defer when active-session state is unknown, and keep `/api/__update` protected by HMAC rather than bearer auth. See [docs/guides/auto-update.md](docs/guides/auto-update.md).
- On Windows, use `path.sep` for resolved-path prefix guards and `mtimeMs` for timestamp tests. Start setup or diagnosis with [docs/guides/windows-setup.md](docs/guides/windows-setup.md).
- Cloudflare Access requires bearer authentication on every external request, including `/healthz`; localhost health checks are unaffected. See [docs/guides/remote-access/cloudflare.md](docs/guides/remote-access/cloudflare.md).

## Compatibility

Streamer/mobile compatibility is advisory, not a change gate. For a wire rename, removal, or changed status/event vocabulary, search the adjacent mobile source and report exact consumers; additive changes need no check. See [docs/compatibility/tb-mobile.md](docs/compatibility/tb-mobile.md).

Do not repurpose these released contracts:

- `Authorization: Bearer <token>` and `/ws?key=<token>`
- Pairing keys shaped as `tb_<32-hex-chars>`
- Status meanings for `running`, `waiting_input`, `completed`, `failed`, `on_hold`, and `idle`
- Menubar dependencies: default port 8766, `server.yaml` port fallback, and `/healthz` returning `{ ok, version }`

## This repository is public — never commit a real identifier

`RonenMars/threadbase-streamer` is a **public** repository. Documentation, skills, tests and fixtures must never carry a real deployment identifier.

Never commit: a real tunnel hostname, a Cloudflare account id, a Zero Trust team domain (`<team>.cloudflareaccess.com`), an API key, a device token, or a private LAN topology beyond what is already published.

Use RFC 2606 reserved names instead — `example.com`, `tb.example.com`, `example.cloudflareaccess.com` — so a reader can tell at a glance that a value is illustrative.

Two failure modes this rule exists for, both of which happened here:

- **A scan for credentials does not catch a hostname.** A previous scrub searched for keys and tokens, came back clean, and left a real tunnel host in twelve files for weeks.
- **A placeholder can assert a falsehood.** Replacing a statement of fact — "the streamer is exposed at `<real host>`" — with an example host makes the sentence read as true when it is not. Rephrase to drop the identifier instead, and keep the operational fact.

Where a real value is genuinely needed to run something, it belongs in untracked local config, never in a tracked file.

## Repository workflows

- GitHub Issues are the worklist, and new work starts as an issue. Status, priority and roadmap live on the [ThreadWave board](https://github.com/users/RonenMars/projects/2), not in docs; plans in `docs/` carry design and reasoning only. Follow [docs/agents/issue-tracker.md](docs/agents/issue-tracker.md).
- `CHANGELOG.md` is generated; never edit it manually. Milestone merge PRs carry the `milestone` label and add manually written notes under `docs/release-notes/` using `_template.md`.
- When setup, deployment, or runtime exposes an undocumented failure, ask before adding it to `docs/troubleshooting.md`; document symptom, cause, and fix alongside the code change.
- Merging is rebase-then-squash, one PR at a time, only on green CI (full rules: `CLAUDE.md` → "Merging PRs"). Three repo behaviours trip automation: semantic-release pushes a `[skip ci]` release commit to `main` after every merge and protection requires up-to-date branches, so wait for it before the final rebase; GitHub auto-deletes head branches, so check `gh pr view <N> --json state` says `MERGED` before any branch cleanup (deleting the head of a refused merge closes the PR); the push hook in `scripts/git-hooks` rebases and rewrites SHAs, so compare content with `git patch-id`, not SHAs.

## Headless Linux agents

Node 22–24 is supported; use the repository `.nvmrc` when available. Build before running because `npm run dev` only watches the tsup build.

On Linux, run `node dist/cli.cjs serve --prod`; the unsupervised lifecycle path supports only macOS and Windows. That still reads `~/.threadbase/` unless `THREADBASE_CONFIG_DIR` is set. Live PTY testing requires a `claude` executable; `docker/claude-code-stub/claude.js` is the reviewer-safe stub. Session start also requires `--browse-root`. Postgres and Temporal are optional and off by default.

## Issue status updates

Any change traceable to an existing issue ends with a status update on that issue — code, docs, tests, config, a revert, or a deletion all count. The issue is the record; a commit message, a PR body, or a chat reply is not a substitute.

- **Completed** — close the issue, with a comment naming what landed and where (PR or commit).
- **Partly completed** — leave it open and comment with what is done, what remains, and anything the remainder now depends on.
- **Not done** — leave it open and comment with why: blocked, superseded, out of scope, or a precondition that has to change first.

Never close an issue that was not actually finished, and never leave finished work with the issue still open. If one change resolves several issues, update each of them.
