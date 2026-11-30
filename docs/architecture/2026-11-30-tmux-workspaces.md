# tmux Workspaces — phase 0 findings and phase 1

**Date:** 2026-11-30
**Status:** phase 1 implemented behind `tmuxWorkspaces` (off by default). Phases 2–5 not started.
**Builds on:** [Connect live](2026-11-28-external-agent-control.md), whose shared tmux client (`src/tmux/`) this reuses and extends.

## Problem

A developer wants one project workspace (agents, a dev server, a test watcher) that keeps running while the phone disconnects and the streamer restarts, and that they can attach to at the desk.
tmux supplies persistent panes and native attach. The product unit is a Threadbase Workspace with a stable id, a project, and a topology; tmux is the backend.

## What phase 1 ships

| Piece | Where |
| --- | --- |
| Start mode for the shared client (`-f <conf>` instead of `-N`, provisioning only) | `src/tmux/client.ts` `createTmuxExec({ startServer })` |
| Safe builders: `directArgv`, `escapeFormat`, `isManagedSessionName`, id guards | `src/tmux/client.ts` |
| Topology inventory: session, window, pane ids, pid, dead status, linked flag, our markers | `src/tmux/pane-inventory.ts` `listTopology` |
| Dedicated server: socket dir 0700, fixed config, provisioning lock, identity + instance marker | `src/workspaces/managed-server.ts` |
| Host check (platform, Linux service cgroup) | `src/workspaces/host.ts` |
| Pure reconciler | `src/workspaces/reconciler.ts` |
| Create (idempotent), list, get, boot reconcile, crash recovery | `src/workspaces/service.ts` |
| Tables (runtime migration 013) | `src/db/runtime-migrations/013_create_workspaces.sql`, `src/workspaces/repository.ts` |
| `GET /api/workspaces`, `POST /api/workspaces`, `GET /api/workspaces/:id` | `src/api/routes/workspaces.routes.ts` |
| `tb-streamer workspaces setup\|grant\|list\|revoke` | `cli/workspaces.ts`, `cli/index.ts` |

### Enablement

All three are required, mirroring Connect live:

1. The `tmuxWorkspaces` flag (`THREADBASE_FEATURE_TMUX_WORKSPACES=1` or `feature_flags: {"tmuxWorkspaces":true}`). Off, every route answers 404 `WORKSPACES_DISABLED`.
2. `tb-streamer workspaces setup` (`~/.threadbase/workspaces.json`, 0600): resolves tmux and the socket path. macOS and Linux only.
3. A grant per device: `tb-streamer workspaces grant --device <id> --scope read|control`. `control` implies `read`. Read-only devices are refused at grant time.

`/api/workspaces` is classified `session:control` for every method, a GET included, because a workspace names project paths and process state.
The handler then requires a device principal holding a local grant: the shared API key gets 403 `DEVICE_CREDENTIAL_REQUIRED`.
Revoking a device (API or CLI) revokes its workspace grants.

The spec suggests new `workspace:read` / `workspace:control` capabilities. Phase 1 uses local grants layered on `session:control` instead, the pattern #1338 chose for Connect live, so no capability preset or device row changes.

### API

`POST /api/workspaces` `{ operationId, name, projectPath }` (strict: any other field is a 400).
`projectPath` resolves through the browse root exactly like session start. `201 { operationId, workspace }`.
The same `operationId` and body again returns `200` with the same workspace and touches tmux not at all; a different body is `409 OPERATION_CONFLICT`.
Errors: `409 UNSUPPORTED_HOST` (`reason`: `SERVICE_CGROUP` | `UNSUPPORTED_PLATFORM`), `409 WORKSPACE_LIMIT` (10 not stopped), `400 PROJECT_PATH_INVALID`, `503 NOT_CONFIGURED` | `TMUX_VERSION_UNSUPPORTED` | `TMUX_UNAVAILABLE` | `OUTCOME_UNKNOWN`, `403 WORKSPACE_NOT_GRANTED`.

`GET /api/workspaces?limit&offset` → `{ workspaces: [{ id, name, projectPath, state, revision, stale, observedAt, paneCount }], nextOffset }`.
`GET /api/workspaces/:id` → the spec's `WorkspaceSnapshot` plus `drift: [{ kind, paneId? }]`. Every capability is `false` in phase 1.
No socket path, tmux id, pid, server generation or argv leaves the server.

`/api/info` carries `tmuxWorkspaces: { supported, reason?, persistence }` whenever the flag is on, absent otherwise.

### Lifecycle

Create writes the workspace, its window, its placeholder pane and a `pending` operation in one transaction, then runs `new-session` on the dedicated server (starting it if absent), sets the markers, and reconciles before reporting success.
The first pane runs `/usr/bin/tail -f /dev/null`: tmux needs a process to make a session, and a shell there would be a remotely reachable one.

Reconciliation runs at boot (flag on), and on list/get at most every 2 s.
`reconcileWorkspace` is a pure function from (record, observation) to record. It has no handle on tmux, so "no implicit launch" holds by construction:

| Observed | Result |
| --- | --- |
| No socket, or "no server running" | `stopped`; live runs → `unknown` (not `exited`: no exit was seen) |
| Timeout, untrusted socket | `unavailable`, `stale: true`, last-known topology kept |
| Different server generation or instance marker | `stopped`, even if a same-named session with our markers exists |
| Our session gone | `stopped` |
| Pane dead | run `exited` (0) / `failed` (non-zero), exit code recorded, pane kept (`remain-on-exit`) |
| Different pid, or same pid with a different OS start time | drift `process_replaced`, run `unbound` |
| Start time unreadable | drift `identity_unverified`, run `unknown` |
| Pane in another session / gone | drift `pane_moved` / `pane_missing` |
| Pane we did not create in our session | drift `unmanaged_pane` |
| Linked window | drift `linked_window` |

Any drift makes the workspace `degraded`. Nothing is reverted, relaunched or killed.
A create the streamer died in the middle of is settled at the next refresh by the exact preallocated session name **and** both markers: bound if present, `failed` (workspace `stopped`) if the server provably lacks it, `unknown` otherwise. It is never re-run.

## Phase 0 findings (tmux 3.4, Linux; measured 2026-11-30)

### Format expansion runs shell commands in some arguments

Beyond #1338's `;` finding, tmux expands formats in several arguments, and `#(cmd)` in a format runs `cmd` through a shell:

| Argument | `#(touch X)` ran? |
| --- | --- |
| `new-window -c <dir>` | **yes** |
| `new-session -s <name>` | **yes** |
| `new-window -n <name>` | no (name became `n`) |
| `set-option … @opt <value>`, then `#{@opt}` | no |
| `-e VAR=<value>` | no |
| argv after `--` | no |

`##` is a literal `#` (`new-window -c 'x##(touch X)y'` created no file and started in `x#(touch X)y`).
So: start directories go through `escapeFormat`; session and window names are only ever opaque (`tbw-<12 hex>`, `main`); display names stay in `runtime.db`.
A directory can be named `#(...)`: `createDirectory` in `browse.ts` refuses only `/`, `\`, `.` and `..`.

**Pre-existing, not changed here:** `src/handoff/tmux.ts` passes the session's project path to `-c` unescaped. A project directory whose name holds `#(...)` would run that command in a shell when the session is handed off. Left for a separate, reviewable fix.

### argv after `--`

| argv | Result |
| --- | --- |
| one element (`"touch X; sleep 1"`) | run via `sh -c` — shell-interpreted |
| `/usr/bin/env -- /usr/bin/touch X` | exec'd directly |
| an element `';'` or ending in `;` | tmux split the command; the next element parsed as a new command (`unknown command: -x`); nothing launched |
| `a\;` → `a;`, `x\\;` → `x;` | the escape eats backslashes, so it is lossy |
| `c ; d`, `#(…)`, `#{…}`, `$HOME`, `~`, quotes, `a\b`, `\`, tabs | verbatim |

`directArgv` therefore prefixes `/usr/bin/env --` (always several arguments, same pid after exec) and refuses any element ending in `;` or containing NUL, and any non-absolute executable.

### Dedicated server and markers

`tmux -f <conf> -S <socket> new-session -d …` starts a server that reads only that file. User options work at every scope used here: session (`@threadbase_workspace_id`), pane (`set -p`, `@threadbase_pane_id`) and server (`set -s`, `@threadbase_server_instance`).
`#{pane_dead_status}` reports the exit code under `remain-on-exit`. `-N` against a killed server answers "no server running" and starts nothing.
Markers are correlation hints only: a user can set the same options. Authority is the server generation (#1338's hash of boot id, server pid and start time, socket inode) plus the instance marker, the pane id within that generation, and the run's pid and OS start time.

### Persistence across a streamer restart

- **Simulated (tested):** a second `WorkspaceService` over the same `runtime.db` reconciles to the same pane pid with no new session (`__tests__/workspaces-tmux.test.ts`). The tmux server daemonizes, so it is not the streamer's child.
- **Linux under systemd: does not persist.** `scripts/deploy-linux.sh` writes a user unit with the default `KillMode=control-group`; a daemonized tmux stays in that cgroup and dies with the unit. `hostSupport` reads `/proc/self/cgroup` and refuses provisioning when the leaf is a `.service` (`409 UNSUPPORTED_HOST`, `reason: SERVICE_CGROUP`). Changing the unit (`KillMode=process`, or launching tmux in its own scope via `systemd-run --user --scope`) is a deployment decision the spec says not to make silently.
- **macOS under launchd: unverified.** tmux's `daemon()` calls `setsid`, leaving the job's process group, which is what launchd signals on stop, so it should survive. Not run on hardware.

## Not verified

- macOS at all: the real-tmux tests skip without tmux, and none ran on a Mac here.
- Any real launchd or systemd restart. The Linux refusal is from reading the unit file and cgroup semantics, not from a measured kill.
- tmux below 3.4. `-N` sets the floor at 3.2; `set -p` needs 3.0.
- A real agent in a workspace pane: phase 1 launches only the placeholder.

## Decisions where the spec and #1338 differed

- **Capabilities:** local grants on `session:control` (see Enablement), not new `workspace:*` capabilities.
- **Shared client:** extended, not forked. `-N` stays the default; only `ManagedServer` builds a start-mode exec.
- **Server registry:** #1338's `checkSocket` / `identifyServer` are reused as is. The dedicated socket is not added to Connect live's allowlist, so Connect live never reads workspace panes and workspaces never touch the user's servers.
- **Role enum:** adds `placeholder` for the inert first pane.
- **Reconcile cadence:** boot plus throttled on read. No background timer yet; it would cost `ps`/`/proc` reads at idle for a feature nobody may be looking at.

## Next phases (from the spec)

- **2**: locally approved launch profiles, provider launch via the existing builders, run binding, screen snapshots, restart/close/stop with confirmation and operation receipts, `workspace_launch_profiles`.
- **3**: mobile workspace overview, scoped events, desktop attach, diagnostics; macOS pilot, Linux after deployment validation.
- **4–5**: topology moves and templates; control-mode streaming and terminal input.
