# REST API Reference

The MCP server that wraps part of this API is documented in [docs/agents/tooling.md](agents/tooling.md#threadbase-mcp-server).
With the `remoteMcp` flag on, the streamer also serves it at `POST /mcp`.

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/healthz` | Health check |
| GET | `/api/info` | Server info |
| GET | `/api/flows` | The worker's flow catalogue, asked of a worker on each call: `{flows: [{name, version?, description?, steps}], roles: [{name, description?, mayAsk}]}`. 503 `FLOWS_UNAVAILABLE` when no worker that runs flows answers within 5 s; 400 `MULTI_AGENT_DISABLED` when `MULTI_AGENT_FLOW` is off. A success is what `/api/info` reports as `flows: true`; the field is present only while `MULTI_AGENT_FLOW` is on, false until a read succeeds in this process and false again after one fails. See [multi-agent-mode.md](multi-agent-mode.md) |
| GET | `/api/sessions` | List active sessions; `?unfinishedIn=<folder>` lists that folder's multi-agent sessions whose latest run did not finish |
| GET | `/api/sessions/:id` | Get a session |
| POST | `/api/sessions/start` | Start a terminal session or [start a multi-agent session](#start-a-multi-agent-session) |
| POST | `/api/run-requests` | [Request approval](#request-approval-for-a-run) before starting a run |
| GET | `/api/run-requests` | List pending requests in `requests`, oldest first |
| GET | `/api/run-requests/:requestId` | Read a request and its current status |
| POST | `/api/run-requests/:requestId/answer` | Approve or refuse from a paired device |
| POST | `/api/sessions/resume` | Resume a conversation |
| POST | `/api/sessions/:id/input` | Send input |
| GET | `/api/sessions/:id/run` | A multi-agent session's latest run: steps, attempt records, open card and ending, read from the worker, or the stored ending marked `stale: true` when the worker cannot answer (see [multi-agent-mode.md](multi-agent-mode.md)) |
| GET | `/api/sessions/:id/run/attempts/:step/:attempt` | One attempt's output in that run → `{turnId, step, attempt, output}`; 404 `ATTEMPT_NOT_FOUND`, 503 `TEMPORAL_UNAVAILABLE` |
| POST | `/api/sessions/:id/cancel` | Interrupt a session (SIGINT to its PTY). A multi-agent session stops its current run instead and stays open → 200 `{ok: true}`; 409 `RUN_STOP_UNSUPPORTED` for a worker that cannot stop a run, 503 `TEMPORAL_UNAVAILABLE` (see [multi-agent-mode.md](multi-agent-mode.md)) |
| POST | `/api/sessions/:id/terminate` | Stop an agent started outside the streamer (a terminal `claude` / `codex` / `cursor-agent`) without taking it over: SIGTERM, then wait up to 5 s for exit → 200 `{status: "terminated", sessionId, pid}`. 404 unknown session, 409 `TERMINATE_MANAGED_SESSION` (use `/stop` or `/kill`), `TERMINATE_NO_OWNER`, `TERMINATE_OWNER_NOT_TERMINAL` (a Codex app-server hosting other threads), `TERMINATE_KILL_TIMEOUT`; 400 `TERMINATE_NO_PID` |
| POST | `/api/sessions/:id/handoff` | Hand off to Terminal (macOS): stop the streamer's copy of a live session (SIGINT, 5 s, then SIGKILL, 2 s) and resume the same conversation with the agent's own CLI in a window of tmux session `threadbase`, created detached if missing → 200 `{status: "handed_off", tmuxSession, window, attachCommand, terminalOpened?}`. Body `{openTerminal?: boolean}` (empty is fine; a non-boolean `openTerminal`, a body that isn't an object, or invalid JSON → 400 `INVALID_BODY`): with `openTerminal`, also open the terminal app setup picked (see [guides/handoff-terminals.md](guides/handoff-terminals.md) for the list) on the tmux session, unless a client is already attached; `terminalOpened` is true when one opened or was attached, false when none is configured or the launch failed or passed 3 s, and absent without `openTerminal`. Advertised as `handoff` in `/api/info` only once `tb-streamer handoff setup` enabled it, with `tmux` (`false` when the hand-off resumes straight in a terminal app, as it always does on Windows), `openTerminal: true` and `terminalName` while the picked app is on disk. 404 when the streamer has no live runner for the id (unknown, already stopped, or external); 409 `HANDOFF_NOT_CONFIGURED`, `NOT_LIVE` (the runner reports it idle), `NOTHING_TO_RESUME` (no prompt yet, or an unbound Codex or fresh Cursor session), `NO_PID`, `AGENT_NOT_FOUND`, `TMUX_UNAVAILABLE` (tmux cannot run, nothing stopped), `TERMINAL_UNAVAILABLE` (no tmux and the configured terminal app is gone, nothing stopped), `HANDOFF_KILL_TIMEOUT` (tmux not started); with `tmuxPath: null` in the config (always, on Windows) there is no tmux: the agent resumes straight in the terminal app and the 200 is `{status: "handed_off", terminalOpened: true}` with no `tmuxSession`, `window` or `attachCommand`; 500 `HANDOFF_LAUNCH_FAILED` (session stopped and resumable in the app) |
| POST | `/api/sessions/:id/adopt` | Take over an external session: the same terminate step, then resume the conversation under the streamer → 201 `{sessionId}`. 400 `ADOPT_NO_PROJECT_PATH` / `ADOPT_PROJECT_PATH_MISSING` (checked before anything is killed), 409 `ADOPT_NO_OWNER`, `ADOPT_OWNER_NOT_TERMINAL`, `ADOPT_KILL_TIMEOUT` |
| POST | `/api/sessions/:id/adopt-after-turn` | Body `{ pid, acceptIdle? }`: schedule the same adopt for after the Claude session's current turn ends (its `~/.claude/sessions/<pid>.json` reads `idle` after the request, held 2 s; `acceptIdle: true`, for a caller outside that session, also takes an `idle` from before it; dropped after 10 min, when the pid exits, when another pid owns the session at fire time, when the provider CLI is missing, or on shutdown; a dropped job never kills; a respawn that fails after the kill is retried once, then the conversation is left on disk for a manual resume) → 202 `{ scheduled, sessionId, ceilingMs }`, idempotent while pending. Every refusal carries a `code`: 400 `HANDOFF_INVALID_PID` / `HANDOFF_INVALID_ACCEPT_IDLE` / `HANDOFF_SESSION_MISMATCH` / `HANDOFF_NO_PID` / `ADOPT_NO_PROJECT_PATH` / `ADOPT_PROJECT_PATH_MISSING`, 404 `HANDOFF_NOT_DISCOVERED`, 409 `HANDOFF_NO_TURN_STATE` / `HANDOFF_ALREADY_MANAGED` / `ADOPT_NO_OWNER` / `ADOPT_OWNER_NOT_TERMINAL` |
| POST | `/api/sessions/:id/fork` | Fork a Codex conversation into an independent session (`codex fork`). 201/202, 409 `CONVERSATION_BUSY`, 501 `UNSUPPORTED_PROVIDER` |
| PATCH | `/api/sessions/:id/model` | Switch a LIVE session's model: `{model}` → 202. 409 `SESSION_BUSY` mid-turn, 409 `SESSION_IDLE` with no PTY, 501 `UNSUPPORTED_PROVIDER` for Codex |
| PATCH | `/api/sessions/:id/effort` | Switch a LIVE session's effort: `{effort}` (`low`…`max`) → 202. Same error codes |
| GET | `/api/sessions/:id/output` | Get terminal output buffer → `{output}`. With `?lines=N` (integer 1–500) it answers the last N rows of the rendered screen instead → `{ lines: string[] }`; a malformed or out-of-range N is 400. An unknown id returns an empty 200 in both shapes (`{output: ""}` / `{lines: []}`) |
| POST | `/api/sessions/:id/files` | Upload a file attachment |
| GET | `/api/sessions/:id/files` | List a directory of the session's working tree. `dir` is relative to the session cwd (default: the cwd), `limit` 1–1000 (default 500). Answers `{ path, directories, files, truncated }`. Contained by the browse root, checked on the real path; 403 `BROWSE_ROOT_NOT_SET`, 404 `Session not found` / `PATH_NOT_FOUND` / `NO_SESSION_CWD`, 400 `Path outside browse root` or a bad `limit`. A missing path outside the root answers 400, never 404. Requires `fs:browse`. |
| GET | `/api/sessions/:id/files/search` | Fuzzy-search the session's working tree. `q` 1–200 characters, `limit` 1–200 (default 50). Honours `.gitignore` in a git repo; elsewhere a bounded walk that skips `node_modules` and dot-directories. Answers `{ files: [{ path }], truncated }`; paths that no longer exist on disk are dropped. Same session, root and error answers as the listing. A git timeout leaves the walk the last third of the 1.5 s budget. Requires `fs:browse`. |
| GET | `/api/conversations` | Paginated conversation history |
| GET | `/api/conversations/:id` | Full conversation with messages |
| GET | `/project-chats` | Active sessions + historical conversations, combined |
| GET | `/api/projects/summary` | Projects with at least one cached conversation, paginated (`limit`, `offset`) |
| GET | `/api/projects` | **Retired.** Always 410 `{error}` pointing at `/api/projects/summary`; the query string is ignored |
| GET | `/api/search?q=...` | Full-text search across conversations |
| GET | `/api/browse` | Browse the file system. Optional `limit` (1–1000) caps the listing, directories first, and adds `truncated`; without it the response is unchanged |
| GET | `/api/profiles` | List configured scan profiles as a bare array of `{ id, label, emoji, enabled }` in config order; `[]` when none are configured. Never includes `configDir`, under any capability |
| GET | `/api/config/claude-flags` | Allowlisted Claude CLI flags: `{registry, values, extraArgs, persisted}` (admin) |
| PUT | `/api/config/claude-flags` | Update those flags; 403 while `--local-no-auth` is active (admin) |
| GET | `/api/config/feature-flags` | Server feature flags: `{registry, values, sources}`. `registry[].id` matches `FEATURE_FLAGS` keys (not env names). Read-only — flags resolve at boot (admin) |
| POST | `/api/pair/start` / `/api/pair/exchange` | Mobile pairing handshake |

## Start a multi-agent session

With `MULTI_AGENT_FLOW=true`, send either a registered `flow` name or a `definition` to `POST /api/sessions/start`.
Sending both returns 400 `INVALID_BODY`. Omitting both starts a terminal session.

For example, if `GET /api/flows` lists the role `worker`, you can submit this definition.

```json
{
  "definition": {
    "name": "review",
    "steps": [{ "id": "check", "role": "worker", "instructions": "Review the changes." }]
  },
  "idempotencyKey": "review-1"
}
```

A submitted definition can arrange existing roles and supply step instructions.
It cannot change role settings such as tools or set `timeout` or `onTimeout`.
If no worker can supply the catalogue, the streamer returns 503 `FLOWS_UNAVAILABLE`.
An invalid definition returns 400 `INVALID_FLOW_DEFINITION` with a `faults` array containing every fault's `path`, `code` and `message`.
Neither rejection creates a session or reserves the retry key, so you can correct the request and reuse the key.
The worker checks the definition again when the session starts.

## Request approval for a run

Send `projectPath`, `message`, `idempotencyKey` and exactly one of `flow` or `definition` to `POST /api/run-requests`.
The same path rules, rate limit and flow validation apply as for a direct session start.
Reads require `history:read`. Both writes require `session:control`.

A new request returns `requestId`, `status: "awaiting_approval"`, the resolved project path, full message, flow name and version, and `expiresAt` in epoch milliseconds.
A submitted definition includes the full steps with their kinds, roles and instructions.
The streamer sends a fixed localized notification and broadcasts `run_request_changed` with the request ID so clients can fetch the details.
No session starts until approval.

A paired device sends `{"answer":"approve"}` or `{"answer":"refuse"}` to the answer route.
The shared key and unauthenticated loopback cannot answer (403 `PAIRED_DEVICE_REQUIRED`).
Approval rechecks the stored request and returns `started` with a session ID or `failed_to_start` with a code and reason.
Refusal returns `refused`. Unanswered requests expire after 30 minutes, including time spent offline.

Repeating a request with the same key returns its current state without a second notification.
Changing the project, message or flow under that key returns 409 `IDEMPOTENCY_KEY_CONFLICT`.
Use a new key after refusal, expiry or a failed start.
