# Muse Code (`muse`): live contract

Wire identifier: **`muse`**. Display label: **Muse Code**. CLI: **`muse`**.

This is the live half. A Muse conversation can be started, watched, answered and resumed, but it does not appear in the conversation list until the scanner can index it.
Design and reasoning: [the plan](../plans/2026-12-26-muse-provider.md).

Measured on Muse Code 1.5.5, macOS, with a real account, unless a line says otherwise.

## How it runs

The streamer starts `muse serve` and talks to it in JSON-RPC over stdio (`src/muse-runner.ts`).
There is no terminal: `getOutput` is empty, and a client gets chat lines, status and cards.

| Moment | Call |
|---|---|
| Start | `session/start` with an id we mint (a UUIDv7, which Muse requires), the project and any `additionalPaths` as `workspaceRoots`, and `permissionProfile: ":ask-me"` |
| Resume | `session/resume` with the same id; the folders stay the ones the session started with |
| Input | `turn/start`; Muse queues one sent during a turn |
| Stop or Esc | `turn/interrupt` |
| Approval | `approval/decide` |

- The Muse session id is the Threadbase session id and the conversation id.
- `:ask-me` is explicit because Muse's default profile lets a model approve on the user's behalf, and then no card reaches the phone.
- `--trust-workspace` is never passed, so a project's own Muse configuration loads only if the user trusted that folder in Muse.
- The server-wide Claude defaults (`model`, `effort`, `permissionMode`) and `systemPrompt` are not sent. The protocol has no system-prompt field, and Muse accepts an unknown model at start and then fails every turn.

## Availability

`GET /api/providers` includes `name: "muse"`.
A missing CLI gives `available: false`, and start or resume answer 503 `PROVIDER_NOT_INSTALLED`.
Muse's installer uses `~/.local/bin/muse`, which is searched even when it is not on PATH.
Pin another path with `muse_executable` in `server.yaml`.

```json
{
  "freshSessionId": "explicit",
  "resume": "native",
  "systemPrompt": "unsupported",
  "structuredQuestions": false,
  "permissionGates": true,
  "liveControl": true,
  "multiDirectory": true
}
```

The user has to be signed in to Muse on that machine.
Muse reports a missing login only when a turn runs: the session starts, and the first turn fails with `not logged in` in `failureReason`.

## Status

`running` and `waiting_input` come only from `turn/started` and `turn/completed`, both `statusSource: "turn-signal"`.
Every `turn_started` event gets exactly one `turn_completed`: a turn still open when the next one starts, or when the session ends, closes as `interrupted`, and an end that arrives for it afterwards is ignored.
The `turnId` is Muse's own and is the `run_id` in the session log, so a reader that has only the log can match the turns (all 13 turns recorded on 1.5.5).
`session/statusChanged` is ignored, because it reports `idle` while an approval is open.

- **The turn ends later than the reply.** Muse finished a turn 4 to 17 seconds after the last message was on screen, so a client shows `running` for that long with the answer already there.
- A failed turn returns to `waiting_input` with Muse's message in `failureReason`, cleared when the next turn starts.

## Cards

Approvals and single-choice questions use the existing `permission` card and `POST /api/sessions/:id/permission/answer`.
Labels are Muse's own, because one choice allows a command permanently and the user has to be able to tell.

- A chained command (`a && b`) is approved step by step. Muse sends one `approval/request` for each step that needs an answer, and each gets its own card: "Run this command? (step 1 of 2)".
- `approval/updated` is ignored: it reports a step that was already decided. Showing it as a card asks the same question twice, and the second answer gets a 409.
- A form with several questions, or a multi-select, does not fit one card. The runner cancels it and asks Muse to put the question in plain text.
- The protocol lets Muse put a time limit on a question (`autoResolutionMs`, not seen in practice), so a card can close without a tap.

## Transcript

`<data dir>/muse/sessions/YYYY/MM/DD/<id>/session.jsonl`, where the data dir is `$XDG_DATA_HOME` or `~/.local/share`.
The live stream and `GET /api/conversations/:id` read this same file through `src/utils/museConversationLine.ts`, so both give the same messages.

- User text comes from `runtime.user_intent.accepted`. Replies, tool calls and tool results are shown.
- A few lines have no `payload_type`: `retained_frame` wraps session setup, and `retained_marker` notes a live-only record that was left out, also mid-turn. They carry no chat and are never sent to a client.
- A session that never got a prompt leaves no file, so it cannot be resumed.
- Meta does not document this format. An unrecognised record is classified `unknown`, never dropped silently, and `__tests__/fixtures/providers/muse/1.5.5/` pins the shape.

## A session open somewhere else

Muse allows one writer per session.
Resume then answers 409 `CONVERSATION_BUSY` with `reasonCode: "MUSE_SESSION_ACTIVE"` and `canForce: false`, and `force: true` gets the same answer, because the lock is Muse's own.

## Not supported

- Fork (501), and finding or adopting a Muse session started in a terminal.
- History in the conversation list. That needs a scanner provider.
- Model and effort pickers, and a note on Reject.

## Not tested

- Windows and Linux.
- A usage-limit error. It is expected to arrive as a failed turn, as the billing and login errors did.
- Resume while Muse's own terminal UI holds the session. It was tested against a second `muse serve`.
- How the mobile app shows `failureReason` on a session that is still alive.
