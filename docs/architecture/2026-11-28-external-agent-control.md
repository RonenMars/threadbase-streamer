# External agent control ("Connect live") — phase 0 findings and phase 1

**Date:** 2026-11-28
**Status:** phases 1 and 2 implemented behind `externalControl` (off by default). Phases 3–4 not started.
Phase 2 is in its own section below.

## Problem

An agent the user starts in a terminal is discovered and listed as External, but the app can only rename or terminate it, or Adopt it, which kills the desktop process and respawns the conversation under the streamer.
There is no way to look at, or type into, the same running process from the phone and then return to it at the desk.

Connect live addresses the agent where it already runs: the tmux pane it was started in.
The agent keeps its pid, conversation and cwd. This is a separate action from Adopt (which terminates the owner) and Hand off (which stops the streamer's own copy and resumes it in tmux).

## What phase 1 ships

| Piece | Where |
| --- | --- |
| tmux client: `-N -S <socket>`, timeouts, `TMUX*` env stripped, hex literal builder | `src/tmux/client.ts` |
| Socket allowlist: default socket + locally registered ones; owner, 0700 dir, no symlink | `src/tmux/server-registry.ts` |
| Pane inventory: numeric fields + tty only, linked windows deduped | `src/tmux/pane-inventory.ts` |
| Process table, start identity, foreground proof | `src/tmux/process-table.ts` |
| Bounded, sanitized `capture-pane` snapshot | `src/tmux/screen.ts` |
| Discovered process → exact pane | `src/services/external-control/resolver.ts` |
| Grant check, status, screen | `src/services/external-control/service.ts` |
| Grants table (`runtime.db`, migration 012) | `src/services/external-control/repository.ts` |
| `GET /api/sessions/:id/external-control`, `GET …/external-control/screen` | `src/api/routes/external-control.routes.ts` |
| `tb-streamer external-control setup\|grant\|list\|revoke` | `cli/externalControl.ts`, `cli/index.ts` |

Discovery is unchanged. A connection is never ownership: nothing here touches `SessionStore`, auto-resume, the reaper, adopt, terminate or handoff.

### Enablement

All three are required:

1. The `externalControl` feature flag (`THREADBASE_FEATURE_EXTERNAL_CONTROL=1` or `feature_flags: {"externalControl":true}`). Off, every route answers 404 `EXTERNAL_CONTROL_DISABLED`.
2. `tb-streamer external-control setup` on the machine (`~/.threadbase/external-control.json`, mode 0600). macOS and Linux only.
3. A grant per device and binding: `tb-streamer external-control grant --session <id> --device <id> --ttl 1h`. It resolves the binding locally, shows the provider, pid and pane, and asks for a yes. TTL is capped at 24 h.

There is no API to create a grant. The shared API key never satisfies one (`DEVICE_CREDENTIAL_REQUIRED`): only a device principal holding `session:control` can.
`requiredCapability` classifies every `/api/sessions/:id/external-control*` method as `session:control`, a GET included, because a terminal can show what the transcript does not.
Revoking a device (API or CLI) revokes its grants.

### API

`GET /api/sessions/:id/external-control`

```json
{ "available": false, "reason": "CONTROL_NOT_GRANTED", "runtime": "tmux",
  "capabilities": { "screen": false, "input": false } }
```

A granted device additionally gets `bindingId`, `bindingRevision` (always 0 until input exists), `grantExpiresAt` and `paneInMode`. Nothing else identifying (socket path, pid, tty, pane id) leaves the server.
Reasons: `NOT_CONFIGURED`, `TMUX_VERSION_UNSUPPORTED`, `NOT_EXTERNAL`, `PROVIDER_UNSUPPORTED`, `IDENTITY_UNVERIFIED`, `CONVERSATION_CHANGED`, `TMUX_UNAVAILABLE`, `NOT_IN_TMUX`, `NOT_FOREGROUND`, `AMBIGUOUS`, `DEVICE_CREDENTIAL_REQUIRED`, `CONTROL_NOT_GRANTED`, `GRANTS_UNAVAILABLE`.

`GET /api/sessions/:id/external-control/screen` → `200 { bindingId, cols, rows, cursor, lines, screenRevision, capturedAt, truncated }`, `Cache-Control: no-store`.
Errors: `403 CONTROL_NOT_GRANTED`, `409 EXTERNAL_BINDING_STALE` (with `reason`), `503 TMUX_UNAVAILABLE`.
Lines are the visible screen plus up to 200 history lines, newest kept within 256 KiB, every C0/C1 control except tab stripped.

`/api/info` carries `externalControl: { runtime: "tmux", screen: true, input: false }` when the flag and the local setup are both on, absent otherwise.

## Phase 0 findings (tmux 3.4, Linux; measured 2026-11-28)

### argv does not bypass tmux's command parser

`execFile` keeps a shell out, but tmux parses its own argv as a command sequence. Measured with a pane whose foreground program records every byte it reads:

| argv to `send-keys -l -t %0 --` | bytes the program read |
| --- | --- |
| `a;` | `a` — the `;` was taken as a command separator |
| `;` | nothing |
| `b\;` | `b;` |
| `-x`, `#{pane_id}`, `"q"`, `x'y`, `$HOME`, `{`, `%if`, `c ; d`, UTF-8 | verbatim |

So literal text in argv is unsafe even without a shell: a prompt ending in `;` loses data, and the separator is exactly the hazard the spec warns about.
`send-keys -H <hex bytes>` is byte-exact for all of the above, UTF-8 and emoji included, because a hex token cannot contain anything the parser reacts to. `hexKeyArgs` is the only input builder; `isSafeLiteral` bounds it (4 KiB, no C0/C1, no DEL, no lone surrogates, no newline — Enter is a separate action).
Both are locked by `__tests__/external-control-tmux.test.ts` against a real server, including that `c ; kill-server` arrives as text and the server survives. Phase 1 exposes no input route; the builder exists because the phase 0 gate is "prove safe literal input".

### Foreground binding

The binding is proved, not inferred: the agent pid must be on the pane's tty (`ps -o tty=` vs `#{pane_tty}`), descend from `#{pane_pid}`, and its process group must equal the tty's foreground group (`pgid == tpgid`).
Verified on a real server: an exec'd foreground program passes; `sleep 300 &` in an interactive bash fails as `background`; a process on another pane's tty fails as `tty_mismatch`, which is also what a nested tmux's inner pane looks like from the outer one.
Two discovered agents in one foreground group are `AMBIGUOUS`; so is one agent matching two panes. Cwd, pane titles, window names and `pane_current_command` are never read.

The conversation is re-read from the exact source at bind time — the Claude registry (`readClaudeSessionRegistry`, start-checked) or the Codex rollout the pid holds open — so an in-TUI `/resume` reads as `CONVERSATION_CHANGED` before the next discovery sweep. Cursor, Copilot and Claude teammates have no exact live source and are `PROVIDER_UNSUPPORTED`.

### Identity

- Process: Linux `/proc/<pid>/stat` field 22 (start ticks); elsewhere `ps -o lstart=` (one-second resolution). Unreadable is `IDENTITY_UNVERIFIED`, never a guess.
- Server generation: hash of boot id (Linux `boot_id`, macOS `kern.boottime`), server pid, `#{start_time}` and the socket inode. A server restarted on the same path gets a new generation (tested).
- The grant pins `sha256(provider, conversation, pid, start, serverRef, generation, paneId)`. Any change is a different binding with no grant, so nothing transfers to a new process, pane, server or conversation.
- `-N` on every call: a query against a socket whose server is gone cannot start one (tested).

### The race that remains

Check and use are not atomic. Between the bind and the capture the agent can exit and its shell take the pane; the screen route re-verifies pane, start token and foreground after capturing and answers 409 rather than serving a shell screen.
For input (phase 2) the same window exists between the last check and `send-keys`, plus desktop typing that no lease can stop. This is for trusted same-user terminals, not an isolation boundary.

### Not yet verified

- macOS: the code paths are portable (`ps -o tpgid=,tty=`, `sysctl kern.boottime`), but the real-tmux test has only run on Linux here. CI's macOS runner skips it when tmux is absent.
- Real Claude Code / Codex panes: the binding is exercised with stand-in processes. A pilot on a real agent pane is the next check before phase 2.
- Minimum tmux: the code requires 3.2 (`-N`); the spec proposes 3.3a. Only 3.4 has been run.

## Alternatives considered

- **A tmux-backed `SessionRunner`.** Rejected: it would make the session managed, so the registry, busy probe, reaper and auto-resume would treat a desktop process as the streamer's to stop or resume.
- **`send-keys -l` with the text as one argv element.** Rejected after measurement, above.
- **`pipe-pane`, global hooks, or writing to `/dev/tty*`.** Rejected: each mutates the user's tmux or bypasses it.
- **Grants over the API.** Rejected for phase 1: a remote caller could then grant itself. The grant is a local act by the user who owns the tmux server.

## Phase 2: leases, input and receipts (2026-12-05)

| Piece | Where |
| --- | --- |
| Input scope on grants (`tb-streamer external-control grant --input`) | `repository.ts`, `cli/externalControl.ts` |
| Writer leases, in memory | `src/services/external-control/leases.ts` |
| Action allowlist, request schemas, tmux argv | `src/services/external-control/input-policy.ts` |
| Durable receipts (`runtime.db`, migration 014) | `src/services/external-control/receipts.ts` |
| connect / renew / input / disconnect, `liveControl` projection | `service.ts`, `external-control.routes.ts`, `session-store.ts` |

No file under `src/tmux/` changed: text still goes through `hexKeyArgs`, and a key is `send-keys -t %N <name>` with the name taken from a fixed table.

### Grants

A grant is view-only unless it was made with `--input`; phase 1 grants stay view-only after an upgrade. The CLI prints that typing from the phone is the same as typing at the desk and that nothing sends Enter on its own.
There is still no API to create a grant.

### Leases

One writer per binding, any number of viewers. `connect` needs a device principal whose grant on the *current* binding has the input scope, and the `bindingId` the client saw: a different one is `409 EXTERNAL_BINDING_STALE` with `reason: "BINDING_CHANGED"`.
TTL 30 s, renew every 10 s (`renewAfterMs`). A renew re-runs the whole bind and grant check, so a revoked grant or an exited agent ends the lease on the next renew. Another device's live lease is `409 CONTROL_LEASE_HELD`; the same device connecting again fences its own older lease.
Leases live in memory: after a restart there is no connection left to hold one. Any bind that finds a different binding, or none, drops the session's leases.
`disconnect` needs no tmux and no binding, so it works when the server or pane is already gone. It only releases the lease.
While a lease is live, `POST /:id/adopt` and `/:id/terminate` answer `409 CONTROL_LEASE_HELD`: release first, so one action never becomes another.

### Input

`POST /api/sessions/:id/external-control/input`

```json
{
  "bindingId": "ext_9f82…",
  "leaseId": "lease_…",
  "operationId": "op_6a2d…",
  "expectedRevision": 0,
  "screenRevision": "sc_…",
  "action": { "type": "text", "text": "Review the current diff" }
}
```

`action` is `{ type: "text", text }` (1 B–4 KiB UTF-8, no control characters, no newline) or `{ type: "key", key }` with `key` one of `enter`, `escape`, `tab`, `shift_tab`, `up`, `down`, `left`, `right`, `backspace`, `interrupt` (`C-c`). There is no raw keys field and no multi-key action.
**Enter is never sent with text.** A pending approval reads Enter as consent, so the client submits with a second, explicit `key: enter` action.

Checked in this order, inside a per-binding queue: an existing receipt for this device + binding + operation id; the bind; the grant's input scope; the lease; `expectedRevision` equal to the binding's input revision; the pane not in a mode; a fresh capture whose `screenRevision` equals the one the user saw; the agent still the pane's foreground owner.
Then a `pending` receipt is written, and only then are keys sent.

| Answer | Meaning |
| --- | --- |
| `200 { status: "accepted", operationId, revision }` | tmux accepted the command. Not that the agent read it. |
| `200 { …, replayed: true }` | The same operation was already accepted; nothing was sent again. |
| `409 REVISION_CHANGED` (`revision`) | Another write landed first. |
| `409 SCREEN_CHANGED` (`screenRevision`) | The pane no longer shows what the user chose from. |
| `409 INPUT_CONTEXT_UNVERIFIED` (`reason: PANE_IN_MODE`) | Copy mode or similar would swallow the keys. |
| `409 OUTCOME_UNKNOWN` (`reason: pending\|unknown`) | The keys may have landed. Never retried; the user reviews the screen. |
| `409 OPERATION_CONFLICT` | Same operation id, different request. |
| `409 LEASE_NOT_HELD` / `CONTROL_LEASE_HELD` | Connect first / another device is connected. |
| `409 EXTERNAL_BINDING_STALE`, `403 CONTROL_NOT_GRANTED` (`INPUT_NOT_GRANTED`, `DEVICE_CREDENTIAL_REQUIRED`), `429 RATE_LIMITED`, `503 TMUX_UNAVAILABLE`, `503 RECEIPTS_UNAVAILABLE`, `400 INVALID_REQUEST` | As named. A 400 never echoes the body. |

### Receipts

`external_control_receipts` in `runtime.db` (migration 014), keyed by device + binding + operation id, holding the request hash and never the text.
`pending` before dispatch → `accepted` on tmux success, `rejected` for a known refusal (a stale revision or screen, a tmux exit status), `unknown` for a timeout. At boot every `pending` row becomes `unknown`: the process that wrote it died between writing and settling, so whether its keys landed cannot be known.
Rows expire after 24 h. No code path re-dispatches a receipt.

### `liveControl` on session responses

External sessions carry `liveControl: { available, reason?, runtime: "tmux", capabilities: { screen, input }, bindingRevision? }` while the flag and the local setup are both on, absent otherwise.
It is device-independent (it goes out on the broadcast session list): `available` means bound to one pane, not that this device may use it. The list is synchronous, so the field answers from the last bind and starts one background bind when that is older than 15 s; before the first one it reads `reason: "CHECKING"`.
`/api/info` → `externalControl: { runtime: "tmux", screen: true, input: true, leases: true }`.
`GET /external-control` gains, for a device whose grant has the input scope, `capabilities.input: true`, `keys` and `lease: { state: none | held_by_you | held_by_other, expiresAt? }`.

### What phase 2 verified, and what it did not

- Verified on Linux, tmux 3.4, stand-in processes: `__tests__/external-control-input-tmux.test.ts` connects, types `review; then stop #{pane_id} 🙂`, sees exactly those bytes and no newline, sends Enter, sees `\r`, and a bystander pane receives nothing; after the agent is killed and its shell takes the pane, connect is refused and the pane gets nothing more.
- Not verified: macOS; a real Claude Code or Codex pane (whether the composer takes hex-typed text the way a terminal paste does, and how the permission gate reacts to `SCREEN_CHANGED` in practice). Those are the pilot gate before the flag goes on for anyone.
- Not built: `external_control_state` / `external_screen_changed` WS events (clients poll the screen), structured prompt answers (phase 3), a desktop-typing warning stronger than the client copy.

## Next phases

- **3**: provider adapters that recognise a verified composer and route prompt answers through the existing prompt registry.
- **4**: control-mode streaming.
