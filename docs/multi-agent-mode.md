# Multi-agent mode

When `--multi-agent-flow` (or `MULTI_AGENT_FLOW=true`) is set, multi-agent runs are available on this streamer: a session started with a `flow` (or a `definition`) runs through a Temporal-orchestrated multi-agent pipeline instead of a node-pty session.
Terminal sessions still work alongside them: a start body with neither field makes a PTY session, whatever the flag says.

To compare the two modes side by side, run two tb-streamer processes on different ports — one with the flag, one without.

## Required services

Multi-agent mode requires a Temporal server and a `tb-multi-agent` worker process. For local dev:

```bash
# Terminal 1: Temporal dev server
temporal server start-dev --ui-port 8233

# Terminal 2: tb-multi-agent worker
cd ../tb-multi-agent
npm run worker

# Terminal 3: tb-streamer in multi-agent mode
cd ../tb-streamer
MULTI_AGENT_FLOW=true PROGRESS_HMAC_SECRET=shared-dev-secret \
  ANTHROPIC_API_KEY=... \
  npm run dev -- --multi-agent-flow --port 3456
```

`PROGRESS_HMAC_SECRET` MUST match between the two processes — set it in both `.env` files.

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `MULTI_AGENT_FLOW` | (unset) | Set to `true` (or use `--multi-agent-flow`) to make multi-agent runs available. Terminal sessions work either way. |
| `PROGRESS_HMAC_SECRET` | `dev-secret-change-me` | Shared secret with the worker. Match both processes. |
| `TEMPORAL_ADDRESS` | `localhost:7233` | Temporal server gRPC. |
| `TEMPORAL_NAMESPACE` | `default` | Temporal namespace. |
| `TEMPORAL_TASK_QUEUE` | `agent-tasks` | Task queue both processes use. |
| `PROGRESS_DEDUPE_CAPACITY` | `1024` | Per-session LRU size for event dedupe. |
| `PROGRESS_WEBHOOK_TIMESTAMP_SKEW_SECONDS` | `300` | Reject events with timestamps outside this skew. |
| `AGENT_PAYLOAD_LIMIT_BYTES` | `1572864` | Threshold for the `SESSION_HISTORY_FULL` guard (1.5 MB, 75% of Temporal's 2 MB ceiling). Returns HTTP 413 with `code: SESSION_HISTORY_FULL` when exceeded. |
| `AGENT_TRAJECTORY_LOG_BYTES` | `512000` | Byte threshold that triggers a WARN log trajectory entry independently of turn count. |
| `AGENT_TRAJECTORY_LOG_TURNS` | `20` | First turn count at which to emit trajectory WARN logs, then every 5 turns. |
| `AGENT_SESSION_BUSY_RETRY_MS` | `1000` | `retryAfterMs` value returned in 429 `SESSION_BUSY` responses. |

## Release order

The pieces ship in this order: `@threadbase-sh/agent-types` 1.3.0, then the orchestrator worker on every host, then the streamer, then the app.
The streamer sends `flow: "default"` to any worker, and any other flow name or a `definition` only after a catalogue read has succeeded, so a worker that predates flows is never sent one.
End open multi-agent sessions before upgrading the streamer, and before rolling a worker back.
An app build released before flows sends no `flow`, so on this streamer it starts terminal sessions only.

The recorded `build-feature` run in the types package (`fixtures/build-feature-run.json`) is replayed through the progress route by `__tests__/agent/recorded-run.test.ts`, so the frames the streamer relays stay the ones the app is tested against.

## Runtime API (Plan 3.5)

The start body decides the kind of session, and input and stop follow the session:

- `POST /api/sessions/start` with a `flow` (a name from the worker's catalogue; `"default"` is the worker's default flow) or a `definition` (a submitted flow), exactly one of them, makes a multi-agent session.
  Optional fields: `conversationId` (resume), `path` (the project directory, relative to the browse root and checked the same way as a PTY start), `message` (the first message, sent with the start as its first run) and `idempotencyKey` (1–200 characters).
  The resolved path is stored as the session's `projectPath` and passed with the flow to `orchestratorWorkflow(sessionId, { projectPath, flow | definition })`; an invalid path or body is `INVALID_BODY`.
  With a `message`, the workflow is started and sent its first `userInput` in one Temporal call (signal-with-start), and the response carries the run's `turnId`.
  Returns 200 with `{id, sessionId, conversationId, status: "running"}`. For a new conversation, `conversationId` equals `sessionId`; on resume, `conversationId` is the session being carried on from, and `sessionId` is freshly generated.
  Resuming a conversation that was already resumed carries on from its latest session, so `conversationId` can differ from the one supplied.
  A deleted latest session is skipped: resume continues from the newest session in that chain whose transcript still exists.
  Ending a session without delete leaves its transcript in place, so resume still carries on from that latest session.
  Every turn is sent with the conversation so far: the session's own turns, after those of the conversation it resumed (and of any that one resumed in turn).
  Each start is recorded in `agent_runs` in `runtime.db` before the workflow starts. A repeat with the same `idempotencyKey` and the same request (project, conversation, message, flow or definition) answers with the first session and starts nothing; the same key with a different request is 409 `IDEMPOTENCY_KEY_CONFLICT`.
  A start that Temporal refuses (503 `TEMPORAL_UNAVAILABLE`) leaves no session and no record, so the same key can be retried.
  A `flow` or `definition` while `MULTI_AGENT_FLOW` is off is 400 `MULTI_AGENT_DISABLED`.
  Any worker runs `default`, so it starts with no further check.
  Any other `flow`, or a `definition`, first reads the worker's catalogue (`catalogueWorkflow`, 5 s limit): no answer is 503 `FLOWS_UNAVAILABLE`, and a name the catalogue does not list is 400 `UNKNOWN_FLOW`; neither records a run.
- `GET /api/flows` returns that catalogue, and `GET /api/info` carries `flows` while `MULTI_AGENT_FLOW` is on: `false` until a catalogue read succeeds in this process, `true` after one, and `false` again after a read fails, so a worker rolled back to one that predates flows is caught at the next read.
- `POST /api/sessions/:id/input` on a multi-agent session accepts `{text: string}`. Returns 202 with `{turnId, status: "queued"}` on success.
  A rerun button sends `{rerun: {choice: "start" | "continue", runId}}` instead of `text`, naming the stopped or failed run by its turn id.
  The streamer forwards the choice in the `userInput` signal and writes the button's label ("Run again from the start", "Continue from <step>") as the person's line.
  The worker answers a run that is not the latest with a `terminal_failure` coded `RERUN_NOT_LATEST`.
- `POST /api/sessions/:id/stop` and `/kill` cancel the session workflow (`session-<id>`), mark the session `idle` and release its turn lock. Returns 200 with `{event: "stopped", sessionId}`, or `{status: "already_idle"}` for an ended session. A workflow already gone from Temporal still ends the session; 503 `TEMPORAL_UNAVAILABLE` leaves it running. `?delete=true` also soft-deletes the conversation; `?when=idle` needs a PTY and answers 404 in this mode.
- `POST /api/sessions/:id/cancel` stops the session's current run and leaves the session open: it sends the `stop` signal (`{turnId}`) to `session-<id>` and answers 200 `{ok: true}`, also when no run is in flight or that run was already stopped.
  An open sign-off card for that run closes once Temporal has taken the signal, so a later answer gets 409 `gate_closed`; 503 `TEMPORAL_UNAVAILABLE` leaves the run and its card as they were.
  A run that has sent no event yet is ended by the streamer itself: the session goes back to `waiting_input` with `ending: "stopped"`, its turn lock is released, and a final `agent_output` frame (`stage: "done"`, `ending: "stopped"`) is broadcast; any later event for that run is dropped.
  A started run whose events carry no `flow` comes from a worker that cannot stop a run, and answers 409 `RUN_STOP_UNSUPPORTED`.
- `GET /api/sessions/:id/run` returns the session's latest run as the worker holds it (the `runState` query on `turn-<turnId>`): `{run: {turnId, stale: false, flow, steps, attempts, overruled, card?, ending?}}`, or `{run: null}` before the first message.
  The run is the one in flight, else the last one `agent_runs` recorded; every accepted message records its turn id there, so the run is found again after a restart.
  Each read brings the session in line with the answer: a run whose final event was lost ends (its ending is stored and the turn lock released), a card the worker still waits on is registered again, and a card it no longer waits on closes.
  When the worker cannot answer (it is unreachable, or Temporal no longer keeps the run), the route returns `{run: {turnId, stale: true, ending?}}` with the ending runtime.db last stored, and no step list.
- `GET /api/sessions/:id/run/attempts/:step/:attempt` returns one attempt's output as `{turnId, step, attempt, output}`; 404 `ATTEMPT_NOT_FOUND` when that attempt left none or the session has no run, 400 `INVALID_BODY` for an attempt that is not a whole number from 1, and 503 `TEMPORAL_UNAVAILABLE` when the worker cannot answer.
- `GET /api/sessions?unfinishedIn=<folder>` answers a plain array of the folder's multi-agent sessions whose latest run did not finish: it stopped, failed, or is still running or waiting. Pagination parameters do not apply to it.
- `GET /api/conversations/:id` carries `meta.flow` (`{name, version}`) when the conversation's latest surviving `agent_runs` row names a flow, which "Resume" preselects; a deleted latest session is skipped, and with no surviving row the field is absent.
- **After a restart** every session whose `agent_runs` row is still open (the session was not ended with `/stop` or `/kill`) is registered again before the listener binds, because the worker treats a progress 404 for an unknown session as final.
  A run with no stored ending keeps its turn lock (`running`) until its state is read; the read runs in the background, as the run route's read does, and is retried after 5 s, 30 s, 2 min, 10 min and 30 min while the worker cannot answer.
- Both endpoints emit structured error responses `{error, code}` where `code` is one of the values defined in `src/agent/errors.ts`: `SESSION_NOT_FOUND`, `SESSION_HISTORY_FULL`, `SESSION_BUSY`, `INVALID_SESSION_STATE`, `CONVERSATION_NOT_FOUND`, `INPUT_REQUIRED`, `INVALID_BODY`, `TEMPORAL_UNAVAILABLE`, `NOT_APPLICABLE_IN_MULTI_AGENT_MODE`, `INTERNAL_ERROR`, `MULTI_AGENT_DISABLED`, `IDEMPOTENCY_KEY_CONFLICT`, `FLOWS_UNAVAILABLE`, `UNKNOWN_FLOW`, `RUN_STOP_UNSUPPORTED`, `ATTEMPT_NOT_FOUND`. Existing PTY endpoints continue to return unstructured `{error}` only (retrofit deferred — see `tb-multi-agent/docs/plans/structured-error-codes-retrofit.md`).
- **429 `SESSION_BUSY`** is returned when a turn is already in flight for that session; the response body carries `retryAfterMs` (default 1000). Mobile clients should retry after the hint.
- **413 `SESSION_HISTORY_FULL`** is returned when the composed `UserInputSignal` exceeds the configured payload limit (default 1.5 MB, 75% of Temporal's 2 MB ceiling). The mobile app should branch on this code to prompt "start a new conversation."

### Reading a session back

A session object of a multi-agent session carries `multiAgent: true` and `currentTurnId`; a PTY session has neither field.
`currentTurnId` is the id of the turn in flight, or `null` when none is, in `GET /api/sessions`, `GET /api/sessions/:id` and every `session_update` that carries the session.
It stays set while a sign-off card is up, when the status is `waiting_input`, so a client that joins mid-turn can tell an open turn from one that ended without an answer.
It has no terminal, so a client shows the conversation instead.
A session started without `path` has an empty `projectPath` and no `failureReason`.

The status is `running` from an accepted input until the turn ends, and `waiting_input` after `stage: "done"` or `terminal_failure` for that turn; both changes are broadcast as `session_update`.
A late event for an earlier turn changes nothing.
No push notification is sent when a multi-agent turn ends.

`GET /api/conversations/:id` answers with each accepted prompt and each final answer, in the same shape and with the same `msg_limit` paging as any other conversation, plus one row for each turn that failed.
They come from `<sessionId>.jsonl` under `THREADBASE_CONVERSATIONS_DIR` (default: `conversations/` beside the cache directory), so they survive a restart.
A turn that ends in `terminal_failure` keeps its prompt and gets an `assistant` row whose `text` is the failure reason (the `turn_failure` frame's `reason`, `"unknown"` when the worker sent none) and which carries `failed: true`.
No other message has a `failed` field, so a client that ignores it shows the reason as an answer.
The row is written before the `turn_failure` frame is broadcast, so a client that refetches on the frame finds it.
It is written only for the turn that holds the lock: a replayed event (same `eventId`), a late failure for an earlier turn, or a failure after `stage: "done"` writes nothing.
If the write fails it is logged as `could not save the failed turn` and the turn still ends: the frame goes out, the lock is released and the status becomes `waiting_input`.
`?delete=true` renames the file to `<sessionId>.jsonl.deleted`.
The conversation list and the search-target endpoint do not include these conversations.

`currentTurnId` is the turn lock itself (on `ManagedSession`), serialized as is: it is set when an input POST acquires the lock, and the `session_update` after the 202 carries it.
The webhook receiver clears it when `stage=done` or `terminal_failure` fires for the matching turn, and ending the session clears it too; the `session_update` each of those sends carries `null`, and on `done` the answer is already in the transcript when it goes out. Two-layer race defense: the HTTP-level 429 check plus the orchestrator's signal-queue serialization (milestone B spec §7.2).

Full design and decision rationale: `tb-multi-agent/docs/superpowers/specs/2026-06-04-plan-3.5-multi-agent-ws-wiring.md`.

## Wire endpoints

- `POST /internal/sessions/:sessionId/progress` — worker → tb-streamer progress webhook. Bypasses Bearer auth (HMAC-only). Signing rule below.

### Progress webhook signing

The sender sets two headers:

- `X-Timestamp` — unix seconds, digits only.
- `X-Progress-Signature` — hex `HMAC-SHA256(secret, "<X-Timestamp>.<raw request body>")`.

The timestamp is part of the signed payload, so a captured request cannot be replayed with a refreshed header.
The streamer answers `401` when `X-Timestamp` is missing or not digits, when it is further than `PROGRESS_WEBHOOK_TIMESTAMP_SKEW_SECONDS` (default 300) from the server clock in either direction, or when the signature does not match.
A body-only signature (the old rule) is rejected; there is no fallback.
Inside the window, a repeated `eventId` still returns `200 {ok: true, deduped: true}` without a broadcast.
Sender and receiver clocks must agree to within the skew.

Why no fallback: multi-agent mode is off by default, so the sender and receiver change together.
Closes the replay gap recorded as M4 in [docs/security/2026-11-02-reverted-hardening-decisions.md](security/2026-11-02-reverted-hardening-decisions.md).
- Existing WebSocket protocol — augmented with `session_update.stage`, `session_update.stalledSinceMs`, plus two new event types: `agent_output` and `turn_failure`. All additive — old clients ignore unknown fields.

### Flow, step and ending

A worker on `@threadbase-sh/agent-types` 1.3.0 tags its events with the run's `flow` (`{ name, version? }`), the `step` it is on (`{ id, label, kind, position, attempt, role? }`) and, on the event that ends a run, `ending` (`finished`, `stopped` or `failed`).
The streamer relays them field for field on `session_update`, `agent_output`, `permission` and `turn_failure`, and holds no step vocabulary of its own: a step id or kind the worker adds later reaches the app unchanged.
An event without them is relayed exactly as before, with none of the three fields.
`agent_output.role` is the step's `role` when the step names one, and otherwise the role its stage implies, as before.
The session keeps the latest `flow`, `step` and `ending`, which `GET /api/sessions/:id` returns and a card replayed to a late subscriber carries.
An `ending` is also written to the run's `agent_runs` row (`latest_turn_id`, `latest_ending`), so it survives a restart.

A new `gate_open` sends the needs-you push: a `question` intent as "asked a question" without action buttons, anything else as "needs your approval".
The push uses the notifier's fixed, localized copy and never carries the prompt, its options, the flow's name or a step's label.
A `gate_open` sent again for the same gate sends nothing more; a new `gateId` sends a new push.

### Agent questions

A worker sends `gate_open` with `intent: "question"` and a final stop option.
The registry prompt offers the suggestions with `allowOther: true` and uses text input when there are no suggestions.
A nonblank text response to `POST /api/sessions/:id/prompt/answer` reaches the worker with `optionIndex: -1` and the original text.
A suggested answer keeps its zero-based index.
Older clients get a `permission` frame with the suggestions followed by Stop, or just Stop when there are no suggestions.

### Sign-off gates

A worker that asks for a human answer sends `gate_open` (`{ gateId, prompt, detail?, options }`, from `@threadbase-sh/agent-types` 1.1.0).
The streamer turns it into the `permission` card mobile already shows, with options numbered from 1, stores it in the same pending map as a PTY gate, so a client that subscribes later gets it replayed, and sets the session to `waiting_input`.
`POST /api/sessions/:id/permission/answer` runs the usual gate, option and label checks, then sends a `gateAnswer` signal (`{ gateId, optionIndex }`) to the turn's child workflow, `turn-<turnId>`, and answers 200 without closing the card; a failed signal answers 503 and leaves the card up.
The worker's `gate_closed` for the open `gateId` broadcasts `permission_cancelled` and sets the session back to `running`; a `gate_closed` for an earlier gate is ignored, and a `terminal_failure` cancels any open card.

The same gate is also a prompt in the streamer's prompt registry, beside the card, so it appears in `prompt_snapshot` and in `pendingPrompts` on `GET /api/sessions` with `intent: "approval"`, the gate's options in order, `expiresAt: null` and `provenance: { source: "provider", confidence: "authoritative" }`.
The `permission` frame is unchanged: it does not carry the `promptId`.
`POST /api/sessions/:id/prompt/answer` sends the same `gateAnswer` signal, with `optionIndex` being the chosen option's position.
A failed signal answers 502 `provider_error` and leaves the prompt open, while the legacy route answers 503 for the same failure.
A successful legacy answer resolves the prompt with reason `answered_legacy`, so a later contract answer gets 409 `already_resolved`.
The legacy route itself is unchanged: a second legacy answer is still forwarded to the worker.

**A note beside an option.**
The options a `gate_open` lists in `noteOptions` (those that send the work back, `retry` or `retry-stronger`) carry `acceptsNote: true`, on the `permission` card's option and on the prompt's option.
Both answer routes accept an optional `text` beside the chosen option and forward it in the `gateAnswer` signal (`{ gateId, optionIndex, text }`), where it becomes the notes the step that runs again receives.
Text beside an option without `acceptsNote`, which includes every option of a terminal session's gate, answers 400 `note_not_accepted` (`reason` on the legacy route, `code` on the contract route) and sends nothing; decisions still require an option.
A card read back from the run route after a restart does not carry `noteOptions` (the worker's `runState` card has none), so its options take no note.

| Event | Prompt state | Reason |
|---|---|---|
| `gate_closed` | `resolved` | `gate_closed` |
| `gate_closed` with `timedOut` | `expired` | `gate_timeout` |
| `terminal_failure` | `cancelled` | `turn_failed` |
| `done` for the gate's turn | `cancelled` | `turn_done` (the card is left as before) |
| `gate_open` with a new `gateId` (rework) | `cancelled` | `replaced`, and a new prompt opens |
| `POST /api/sessions/:id/stop` | `cancelled` | `session_stopped` |
| `POST /api/sessions/:id/cancel` for the gate's run | `cancelled` | `run_stopped` |

A `gate_open` sent again for the same `gateId` keeps its one prompt.
A registry error is logged as `agent.signoff_prompt_failed` (ids only, never prompt text or labels) and never blocks the gate, the legacy answer or the turn lock.
Both are in memory, so a restart loses them; the session's run is read again after the restart (see the restart bullet above), and a card the worker still waits on is registered again.

## Smoke test

With all three processes running, send a user input via the WebSocket as you would in PTY mode. Watch:

- tb-streamer logs show one `POST /internal/sessions/:sessionId/progress` per stage transition.
- The Temporal UI at `http://localhost:8233` shows one `session-<id>` orchestrator workflow with one or more `turn-<id>` children.
- The WebSocket emits `session_update` events with stage transitions and `agent_output` blocks per agent.

## Failure modes

- **Worker can't reach tb-streamer.** Webhook fails silently. Final answer is still queryable via Temporal (`getSessionStage`). The frontend reconciles state on WS reconnect.
- **tb-streamer can't reach Temporal.** Server logs the connection error. `MULTI_AGENT_FLOW` requires Temporal — start it before tb-streamer.
- **HMAC misconfig.** Webhook receiver returns 401. Worker logs the 401 and gives up after its retry window. No events reach the UI.
- **tb-streamer restart.** Per-session dedupe map is empty on restart; one duplicate UI event per in-flight Temporal activity retry. See `tb-multi-agent/docs/plans/postgres-dedupe.md` for the durable-dedupe upgrade path.

## Architecture context

- Spec: `tb-multi-agent/docs/superpowers/specs/2026-06-03-tb-multi-agent-mode-design.md`
- Webhook transport: `tb-multi-agent/signed-http-webhook-guide.md`
- Deferred upgrades: `tb-multi-agent/docs/ROADMAP.md`
