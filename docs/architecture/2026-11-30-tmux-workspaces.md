# tmux Workspaces — phase 0 findings and phase 1

**Date:** 2026-11-30
**Status:** phases 1 and 2 implemented behind `tmuxWorkspaces` (off by default). Phases 3–5 not started.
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

## Phase 2: process lifecycle (2026-12-05)

| Piece | Where |
| --- | --- |
| Launch profiles: table, validation, approval check, cwd scope | runtime migration 015, `src/workspaces/launch-profiles.ts`, `WorkspacesRepository` |
| `tb-streamer workspaces profile add\|list\|revoke` | `cli/workspaces.ts`, `cli/index.ts` |
| Agent argv for a terminal: resume (`handoffArgv`) and fresh (`freshTerminalArgv`) | `src/handoff/command.ts` |
| tmux primitives: `new-window`, `respawn-pane` (no `-k`), `kill-pane`, `kill-session` | `src/workspaces/managed-server.ts` |
| Confirmation tokens | `src/workspaces/confirmations.ts` |
| Launch, restart, close/stop with previews, screen, receipts, recovery | `src/workspaces/service.ts` |
| Resume collision probe for a workspace pane | `SessionHandlers.workspaceResumeGuard` |
| Routes | `src/api/routes/workspaces.routes.ts`, `src/api/routes/workspace-aux.routes.ts` |

### Launch profiles

A non-agent pane runs only a profile approved on the machine:

```bash
tb-streamer workspaces profile add metro-dev --label Metro --role dev-server --cwd apps/mobile -- /opt/homebrew/bin/npx expo start
```

The executable must be absolute (no PATH lookup, no shell) and every argument must pass `directArgv` (no element ending in `;`, no NUL).
`--cwd` is relative to the workspace's project; at launch it is realpath'd and must still be inside the project, so a symlink out of it is refused.
The profile stores the executable's realpath at approval; if the path now resolves elsewhere (an upgrade, a swapped binary) the launch is refused with `EXECUTABLE_CHANGED` until it is approved again.
Re-adding an id makes a new revision. A request names the revision it was shown, and a pane restarts only at the revision it ran, so any change to the command, argv or cwd scope un-approves every earlier use.
No environment values are stored. `GET /api/workspace-profiles` shows id, revision, label and role only.

### Agents

`kind: "agent"` launches Claude Code or Codex (Cursor and Copilot are refused, `PROVIDER_UNSUPPORTED`: neither has exact pid → conversation evidence yet).
argv comes from the same builders as Hand off to Terminal, so the pane gets the server-wide Claude flags and the default model/effort, and none of the streamer-PTY-only flags (`--settings`, `--permission-mode`).
A fresh Claude gets `--session-id <uuid>`, as the streamer's own PTY start does.
The conversation is bound to the run only on the same exact evidence process discovery uses: Claude's `~/.claude/sessions/<pid>.json`, Codex's one open rollout. The pane's pid is the agent's (`env` execs it). A Claude link is re-read each refresh, since `/clear` changes it.
A resume is refused when any workspace run that may be alive already carries the conversation (`CONVERSATION_BUSY`, `reason: WORKSPACE_RUN`), then passes the resume probe: a live PTY here, a Codex rollout held open, a transcript written in the busy window, or a discovered process resuming it. There is no `force`. A conversation from another project is refused (`CONVERSATION_PROJECT_MISMATCH`): the agent resumes by its working directory.
The dedicated server now starts without `CLAUDECODE` / `CLAUDE_CODE_*` in its environment, for the reason `buildSpawnEnv` strips them.

A workspace agent is also an External session to process discovery, like any agent in a terminal.

### Mutations

Every mutation is: replay check → reconcile → preconditions → intent (pending receipt plus any new rows) → one tmux command at verified ids → reconcile → receipt.
A refused precondition writes no receipt and runs no tmux command.

| Route | Body | Notes |
| --- | --- | --- |
| `POST /api/workspaces/:id/panes` | `{ operationId, expectedRevision, label, role?, launch, placement? }` | `201 { operationId, paneId, runId, workspace }`. One window per pane (`placement.kind: "new-window"`). 12 open panes max. |
| `GET /api/workspaces/:id/panes/:paneId/screen` | — | `read` grant. `capturePane`: 200 history lines, 256 KiB, control bytes stripped, never stored. A dead pane shows its last screen. |
| `POST /api/workspaces/:id/panes/:paneId/restart` | `{ operationId, expectedRevision }` | Only a pane tmux reports dead (`PROCESS_STILL_RUNNING` otherwise). Relaunches the pane's stored launch after the same checks, as a new run. An agent with a bound conversation resumes it; otherwise starts fresh. |
| `POST /api/workspaces/:id/panes/:paneId/close-preview` | — | `{ confirmationToken, expiresAt, revision, panes: [{ paneId, role, label, processState, processCount, conversation? }], endsWorkspace }` |
| `POST /api/workspaces/:id/panes/:paneId/close` | `{ operationId, confirmationToken }` | `kill-pane`. Run recorded `exited`, `ended_reason: closed`; pane leaves the topology, history kept. |
| `POST /api/workspaces/:id/stop-preview` | — | Refused (`WORKSPACE_NOT_VERIFIED`, `reason` = drift kinds) while any pane is unmanaged, moved, linked or unverified. |
| `POST /api/workspaces/:id/stop` | `{ operationId, confirmationToken }` | `kill-session`, never `kill-server`. Runs `exited`, `ended_reason: stopped`; workspace `stopped`. |
| `GET /api/workspace-operations/:operationId` | — | The receipt, to the device that submitted it only (404 to anyone else). |

`expectedRevision` that is not current answers `409 WORKSPACE_STALE` with the current `revision`; the client refreshes, it does not retry blindly.
A confirmation token is single-use, lives 60 s in memory, and is bound to the device, workspace, kind, target, revision and an impact hash (pane ids, run ids, pids, process start identities, states). Any topology change between preview and confirm, a streamer restart, or a token used against a different target answers `409 CONFIRMATION_REQUIRED` (`CONFIRMATION_EXPIRED` after 60 s).
A replayed `operationId` returns its stored receipt with `200` and touches nothing; a different body under the same id is `409 OPERATION_CONFLICT`.

Snapshot capabilities are now live: `launch` (active/degraded, not stale, under the pane limit), `stop` (active), per pane `screen` and `close` (the pane is bound in the current server generation and has no drift), `restart` (also dead, and launched by us). `input` stays `false`.

### Uncertain outcomes

A dispatch that fails or times out, or a pending receipt found at the next refresh (the streamer died mid-operation), is settled from what tmux shows:

| Operation | Seen | Result |
| --- | --- | --- |
| launch | a live pane with the operation's pane marker | bound as a new run, receipt `succeeded` |
| launch | no such pane | logical pane closed (it never existed), receipt `failed` |
| restart | the pane alive with a different pid | bound as a new run |
| restart | still dead | `failed` |
| close / stop | the pane / session gone | applied, `succeeded` |
| close / stop | still there | `failed` |
| any | server unreachable | receipt `unknown` (`OUTCOME_UNKNOWN`) |

Nothing is re-run and nothing is killed to compensate.

### Verified (Linux, tmux 3.4, 2026-12-05)

`__tests__/workspaces-lifecycle-tmux.test.ts` on a private socket with fixture processes: profile launch into a marked window, receipt replay, zero tmux mutations on stale/unapproved/revoked/symlink-escape/read-only requests, hostile argv (`#(touch …)`, `$HOME`, `a ; b`) delivered verbatim with no command run, subdir cwd, restart of a dead pane only (new run, same logical pane, other pane untouched), refusal at a changed profile revision, close behind a token invalidated by a topology change, stop refused with an unmanaged pane and then applied (unrelated server untouched), agent launch with `--session-id`, conversation binding from injected pid evidence, both resume refusals, and recovery of a launch from its pane marker.

### Not verified

- macOS, still: nothing here has run on a Mac, and persistence under launchd remains unmeasured.
- A real Claude Code or Codex in a pane. The agent test uses a stand-in script; real registry/rollout binding is the existing process-discovery code, not re-tested against a live agent here.
- `workspaceResumeGuard` against a real conversation (it reuses `resumeSession`'s probe pieces; the workspace tests inject the guard).
- Process counts in previews come from `ps`; tests inject them.

## Next phases (from the spec)

- **3**: mobile workspace overview, scoped events, desktop attach, diagnostics; macOS pilot, Linux after deployment validation.
- **4–5**: topology moves and templates; control-mode streaming and terminal input.
