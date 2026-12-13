# Conversation liveness on the wire

What a client can read to tell whether a conversation is running, without joining it to a session row.

| Field | Where | Meaning |
|---|---|---|
| `ownership: "external"`, `processLiveness: "alive"` | conversation list rows, detail `meta`, search rows | Discovery saw an outside agent process on this conversation. |
| `liveSessionStatus: "running" \| "waiting_input"` | the same places | A session this streamer spawned is working on the conversation (matched on its `id` or `boundConversationId`). Absent when idle, held, or a rehydrated stub. |
| `conversation_updated` with `processLiveness: "alive" \| "gone"` | WebSocket | Discovery saw the outside process appear or exit. Lines-driven `conversation_updated` frames never carry it. |

All additive: a client that ignores them behaves as before.

## How the transition frame is produced

Discovery only runs on request, with a 15 s cache (`refreshDiscovery`).
Each sweep is compared with the previous one and the difference is pushed; the first sweep after boot announces nothing because it has nothing to compare against.
While at least one WebSocket client is connected, `StreamerServer` runs a sweep every `DISCOVERY_SWEEP_MS` (15 s) so an exit is pushed even when no client asks.
With no client connected the timer does no work.

## What it does not cover

A process with no conversation id (Cursor without an id in argv, or Copilot where the lock below names none) never produces a frame.
Provider session records are tracked in issue 1052.

## Copilot session lock

A Copilot CLI process started without `--resume` or `--session-id` gets its id from `<COPILOT_HOME or ~/.copilot>/session-state/<sessionId>/inuse.<pid>.lock`, whose content is the pid.
The record is undocumented and was verified on Copilot CLI 1.0.124 on macOS.
The directory name is the `sessionId` the scanner indexes.
An id stated in argv wins, and the lock is then not read.
The lock exists from startup, before the first prompt writes `events.jsonl`, so the external session can appear before its conversation row does.
A clean exit removes it.
A killed process leaves it behind, so a lock older than the process now holding that pid is ignored.

Not covered:

- A pid that holds two sessions (after `/new` or `/fork`, including after switching back with `/resume`) gets no id, because no file says which one is on screen.
- An argv id stays in force after the user switches sessions inside the TUI.
- A `COPILOT_HOME` set only in the external process's environment is not seen.
- Windows discovery does not enumerate `copilot.exe`.
- A Copilot launched as `node <script>` is not enumerated.
- `-p` runs are not listed.
- Busy or waiting state is not read.
