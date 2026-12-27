# Muse Code as a streamer provider — plan

**Date:** 2026-12-26.
**Shipped contract:** [muse.md](../compatibility/muse.md). Where the build changed the design, the section below says so.
**Repos:** tb-streamer (this plan), then tb-mobile (a provider chip), then tb-scanner (history).

Searched before writing: `muse` in `src/`, `docs/` and `__tests__/` of this repo (no hits, while `grok-build` hits), and issues and PRs matching "muse" in the streamer, mobile, scanner and umbrella repos (none).

Code references are to `main` at `46a23d1e`.
Muse facts were measured on Muse Code 1.5.5 for macOS against a scripted model first, and then with a real account.
§9 lists what was not tested.

---

## 1. Goal and definition of done

A user can start, resume, watch and answer a Muse Code session from the phone, the same way they do with Codex.

Done means:

- `GET /api/providers` lists `muse`, and reports `available: false` on a machine without the CLI.
- `POST /api/sessions/start` with `provider: "muse"` starts a session, and the transcript appears live and on refetch.
- `running` and `waiting_input` follow Muse's own turn events, never a guess, so the "finished" push fires once per turn and only at a real end.
- An approval shows as a card, and Approve and Reject reach Muse.
- Resume works after a hold, a streamer restart and a killed Muse process.
- A session that is open in a Muse terminal is refused with 409, not corrupted.
- A session survives a deploy when the pty-host is on, with no protocol bump.
- Start, resume and answer behave as before for every other provider.
- The tests in §7 pass, each negative one seen red once.

Out of scope for v1:

- Fork, which already answers 501 under the pty-host.
- Discovery of Muse sessions started in a terminal, and adopting them.
- Conversation history that the streamer did not start; that is the scanner PR.
- Model and effort pickers, multi-select questions, and a note on Reject.
- A terminal view: this runner has no screen.

## 2. Approach: drive `muse serve`, not the terminal UI

Muse ships a session host, `muse serve`, that speaks JSON-RPC 2.0 over stdio, one message per line (the Muse Session Protocol, MSP).
It reports turn starts, turn ends, approvals and questions as messages, which are the four things every PTY runner here has to infer from a painted screen.

The repo already has this shape: `src/codex-app-server-runner.ts` drives `codex app-server` over the same kind of link, behind the same `SessionRunner` interface.
The Muse runner is a sibling of it.

Alternatives considered:

- **PTY runner.** It works: the terminal title spins during a turn, and `--trust-workspace` skips the trust gate. It would need a new screen scraper for every card, and it would break when the UI changes. Keep it as the fallback if MSP turns out unusable.
- **PTY plus `muse attach` on the same session.** Not possible: the second writer is refused.
- **`@muse-code/sdk`.** It is MIT and does the same job, but the client needed here is about 100 lines and the repo already has one. Use the SDK's published transcripts as test fixtures instead of its code.
- **ACP (`muse acp`).** An editor protocol with less detail on approvals and turn ends, and nothing else here speaks it.

No feature flag: the provider is only used when a client names it.

## 3. Provider intake

Wire name `muse`, command `muse`, label "Muse Code".

Proposed capabilities:

| Field | Value | Why |
|---|---|---|
| `freshSessionId` | `explicit` | `session/start` takes our id. It must be a UUIDv7; a v4 id is refused. |
| `resume` | `native` | `session/resume`, tested after a clean stop and after a kill. |
| `systemPrompt` | `unsupported` | MSP has no stable field for it. |
| `structuredQuestions` | `false` | See §4.4. |
| `permissionGates` | `true` | Approvals arrive as messages. |
| `liveControl` | `true` | Send, interrupt and answer all work. |
| `multiDirectory` | `true` | `workspaceRoots[]`. Writes to a second folder worked on start and on resume, and a write to an unlisted folder was blocked. |

Paths:

- Binary: `~/.local/bin/muse` by default, with the usual executable override and PATH lookup.
- Log: `<museHome>/sessions/YYYY/MM/DD/<session id>/session.jsonl`, where `museHome` defaults to `~/.local/share/muse`. The file exists as soon as the session starts.

`multiDirectory` is declared for start and resume.
Fork with extra folders is untested, and fork is out of scope.

## 4. The runner

New file: `src/muse-runner.ts`.

### 4.1 Client

Reuse `src/codex-app-server-client.ts`, with two additive changes:

- **Server requests get a handler.** Without one the client still answers every server request with error -32601, as Codex needs. Muse sends approvals and questions as server requests, so its runner takes them and acknowledges each before acting.
- **Errors keep their code.** We need it to recognise `-32021 sessionInUse`.

The first draft planned a separate `src/muse-client.ts`; the two would have been the same file apart from these lines.

Every command carries a `commandId`, also a UUIDv7.
No v7 helper existed in `src/`, so the runner has a small one.

### 4.2 Start and resume

1. Spawn `muse serve` in the project directory, then `initialize` and `initialized`.
2. `session/start` with our id, `workspaceRoots: [projectPath, ...additionalPaths]` as canonical paths (Muse refuses a symlinked or missing folder) and permission profile `:ask-me`; or `session/resume` with the id.
3. Settle on `waiting_input` with `statusSource: "thread-ready"`, which sends no push.

`:ask-me` has to be explicit.
Muse's default profile, `:auto-review`, lets a model judge decide, so most approvals would never reach the phone.

`--trust-workspace` is not passed: trusting a folder's own Muse configuration is the user's decision, made in Muse.

### 4.3 Status

- `turn/started` → `running`, `statusSource: "turn-signal"`.
- `turn/completed` → `waiting_input`, `statusSource: "turn-signal"`, whether it completed, failed or was cancelled.
- Process exit → `idle`.

`turn/completed` came 4 to 17 seconds after the last message, so a client shows `running` for that long with the answer already on screen.
Nothing earlier in the protocol says the turn is over, and guessing is what this runner avoids.

**Never use `session/statusChanged` to end a turn.**
It reports `idle` while an approval is open, which would send "finished" while Muse is waiting on the user.

`sendInput` does not set the status, as in the Codex app-server runner.
A `turn/start` sent during a turn is queued by Muse, so input is passed straight through.

A failed turn puts Muse's short message in `failureReason` and clears it when the next turn starts, as Codex does for its usage-limit screen.
This covers billing and quota errors, which Muse returns as a failed turn on a healthy session.

`cancel()` and a raw Escape both send `turn/interrupt`.
It was accepted in about 10 ms, and the turn then ended as `cancelled`.

### 4.4 Approvals and questions

The existing card path carries this with no new route, host verb or protocol change:

1. Muse sends `approval/request`. The runner calls `onPermissionChange` with one option per choice, using Muse's label and an opaque `answerKeys` token.
2. The user taps. `/answer` calls `sendKeys(sessionId, answerKeys)`, which already crosses the pty-host.
3. The runner's `sendKeys` matches the token to the open card and sends `approval/decide`. A token that is not on the open card is refused.

The token is a per-session counter, valid only for the card on screen.
A chained command is approved step by step, and a tap meant for the first must not approve the second.
Muse sends a new `approval/request` for each step that needs an answer. `approval/updated` only reports the step just decided; the first build made a card of it and asked every question twice.

`runnerOwnsGates()` in `src/api/handlers/sessions.handlers.ts` must include `muse`.
Without it the handler looks for the card on a screen that does not exist and refuses every answer as closed.

Labels stay as Muse sends them, because one choice (`allow_local_prefix`) is a permanent allow and the user has to be able to tell.
Do not set `acceptsNote`: this path would drop the note silently.

The card closes on `approval/resolved`, on a turn end and on process exit.
After a kill with a card open, Muse rejects the approval itself and marks the turn failed, so resume comes back with no pending card and none should be restored.

**Questions.**
The structured question path checks the answer against Claude's painted menu, so Muse cannot use it, hence `structuredQuestions: false`.
Copilot set the precedent: a single choice travels as a permission card.

- One single-choice question → a card, answered with `userInput/answer`.
- Several questions, or a multi-select → `userInput/cancel` with a reason asking Muse to ask in plain text. Leaving it open would stall the turn with nothing on the phone.
- `userInput/settled` closes the card. Muse can time a question out by itself (`autoResolutionMs`), so a card can close without a tap.

### 4.5 A session open somewhere else

Muse allows one writer per session and answers a second with `-32021 sessionInUse`.
Map it to 409 `CONVERSATION_BUSY`, and let `force` not bypass it, since the lock is Muse's and not our guess.

The existing `reasonCode` is Codex-specific, so add `MUSE_SESSION_ACTIVE`.

Only the error's message crosses the pty-host today.
Add an optional `code` to the host's failure reply.
It is additive, so it needs no version bump, and an older host simply omits it.

### 4.6 pty-host

The runner lives in the host like every other one, so sessions survive a deploy.

- `PTY_HOST_PROTOCOL_VERSION` stays at 6. A bump shuts down the running host and every live session in it.
- A host still running an older build does not know `muse` and answers "not implemented yet" until it is idle and gets replaced. That is the correct outcome: it does not fall back to Claude.
- Clear Muse's executable cache where the host clears the others.
- The opt-in idle reaper measures terminal output, and this runner has none. Count Muse's messages as activity, or an active session looks silent.

## 5. Transcript and chat lines

The phone reads chat from the file tail, not from runner events, so the log file is the single source for both the live stream and the refetch.
Building live lines from MSP messages and refetched lines from the file would number the same conversation two ways.

- **Binding.** The id is known and the file exists at start, so this is a lookup, not a race. The existing file watcher is bound to it directly. A UUIDv7 holds its creation time, so look in that day's folder and the days either side instead of walking the tree.
- **Live lines.** New `src/utils/museConversationLine.ts` returns `message`, `ignored` or `unknown`, and `toClientConversationLines` uses it.
- **Refetch.** The log is found by id and read with the same parser, in an early branch of `findConversationByUuid` (`conversations.handlers.ts`). The cache and its classifier stay as they are until the scanner knows Muse.
- **Resume lookup.** The registry row is enough to find the workspace, as with Copilot (`src/server.ts`, near `grokHistoryPath`).

The user's text comes from `runtime.user_intent.accepted` only; `run/started` repeats it.
Replies, tool calls and tool results are shown, in the shapes the other providers use.
Lines with a different shape are `ignored`: `retained_frame` holds session setup, and `retained_marker` notes a record Muse left out.
The folder follows `XDG_DATA_HOME` when it is set.

The log format is not documented by Meta, so an unrecognised record must be reported as `unknown`, never dropped.

## 6. Files

New: `src/muse-runner.ts`, `src/utils/museConversationLine.ts`, `docs/compatibility/muse.md`.

Changed, following the list PR #1484 touched for Grok Build:

- Name and binary: `src/providers.ts`, `src/platform.ts`, `src/config/provider-executables.ts`.
- Capabilities and health: `src/services/providers/capabilities.ts`, `providerHealth.ts`.
- Sessions: `src/live-session-manager.ts`, `src/server-wiring.ts`, `src/server.ts`, `src/api/handlers/sessions.handlers.ts`.
- Client: `src/codex-app-server-client.ts`.
- Transcript: `src/api/handlers/conversations.handlers.ts`, `src/utils/codexConversationLine.ts`.
- pty-host: `src/pty-host/host.ts`, `protocol.ts`, `remote-session-runner.ts`.
- Wording and exports: `src/services/push/notificationCopy.ts`, `src/handoff/command.ts` (`muse resume <id>`), `src/mcp/`, `src/types.ts`, `src/index.ts`.

`src/process-discovery.ts` is unchanged: it lists only the CLIs it knows, so our own `muse serve` child never shows as an external session.
`src/scanner-manager.ts` belongs to the history PR.

## 7. Tests

Write these first and watch each fail.
The runner takes an injected transport, as the Codex app-server runner does, so no test needs the CLI or an account.

Runner:

- A turn goes `running` then `waiting_input`, both as `turn-signal`, for completed, failed and cancelled.
- `session/statusChanged: idle` with a card open leaves the session `running`.
- An approval raises one card; Approve and Reject send the right `choiceId` and requirement id.
- A token from a closed card, or from an earlier stage, sends nothing.
- A turn end and a process exit both close an open card.
- One single-choice question is a card; a multi-select is cancelled; a timed-out question closes its card.
- Start sends a UUIDv7, `:ask-me` and every workspace root.
- `-32021` becomes 409 with `MUSE_SESSION_ACTIVE`, directly and through the pty-host, with and without `force`.

Rest of the server:

- `/answer` on a Muse card succeeds. This fails if `runnerOwnsGates` is not updated.
- The same file gives the same messages live and on refetch.
- An unknown record is counted as `unknown`.
- A missing CLI gives 503 `PROVIDER_NOT_INSTALLED`.
- `muse` is never coerced to `claude-code`.
- The provider suites (`provider-capabilities`, `provider-coercion`, `provider-fixtures`, `platform`, `provider-executable-overrides`, `handoff-command`) cover the new name.

Fixtures go in `__tests__/fixtures/providers/muse/1.5.5/`, generated by script from raw captures with paths and ids replaced.
The SDK repo's MIT transcripts cover the approval and question exchanges.

After the suite is green, break each non-trivial changed line once and confirm a test fails.

## 8. Order of work

One streamer PR for the live runner, in commits that each pass the suite:

1. Name, binary, capabilities, health.
2. Client and runner: start, resume, turns, interrupt.
3. Transcript binding, live lines, refetch.
4. Approval and question cards.
5. Collision mapping and the pty-host error code.
6. `docs/compatibility/muse.md`.

Then, as separate PRs:

- **tb-mobile:** the Muse chip and icon. It lands after the streamer, so the phone never offers a provider the server refuses.
- **tb-scanner:** history indexing, then a streamer bump that swaps the local parser for the scanner's. Never in the live-runner PR.

Before the streamer PR is merged, run one real session from the phone: a normal turn, an approval, a rejection, an interrupt, and a resume after a deploy.

## 9. Not verified, and risks

- **Nothing has run on a phone.** A real account was used through the REST API and WebSocket: a reply, a tool call, one-step and two-step approvals, a refetch, a streamer restart, a refused resume and a resume. The phone run in §8 is still to do.
- **Usage-limit errors** are assumed to arrive as failed turns, like the billing and login errors.
- **How the phone shows `failureReason`** on a session that is still alive needs a check before relying on it.
- **`userInput/cancel` reason:** Muse documents that the model sees a cancelled result, not that it sees our reason text.
- **Question timeout:** whether a client can turn it off is unknown. If not, a question can expire before a phone user reads it.
- **Resume while the Muse terminal UI holds the session** was tested with two hosts, not with the UI.
- **Windows and Linux** are untested.
- **The log format is private to Meta** and can change in any release. The `unknown` count and the versioned fixture are how we would notice.
- **Muse updates often.** The runner should log the version it connected to, and `VERIFIED_AGAINST` should name 1.5.5.

## 10. Sources

- Muse Code: <https://dev.meta.ai/>
- SDK and protocol schema (MIT): <https://github.com/meta-models/muse-code-sdk>, <https://meta-models.github.io/muse-code-sdk>
- Adding a provider here: [adding-a-provider.md](../compatibility/adding-a-provider.md)
- Structured events design: [structured session events](../architecture/2026-08-12-structured-session-events.md)
