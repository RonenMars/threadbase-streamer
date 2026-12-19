# Conversation liveness on the wire

What a client can read to tell whether a conversation is running, without joining it to a session row.

| Field | Where | Meaning |
|---|---|---|
| `ownership: "external"`, `processLiveness: "alive"` | conversation list rows, detail `meta`, search rows | Discovery saw an outside agent process on this conversation. |
| `liveSessionStatus: "running" \| "waiting_input"` | the same places | A session this streamer spawned is working on the conversation (matched on its `id` or `boundConversationId`). Absent when idle, held, or a rehydrated stub. |
| `conversation_updated` with `processLiveness: "alive" \| "gone"` | WebSocket | Discovery saw the outside process appear or exit. Lines-driven `conversation_updated` frames never carry it. |
| `externalTurn` | external session rows | What the outside agent says about its own turn: `state` is `busy`, `shell`, `waiting`, `idle` or `unknown`. `null` when there is no evidence (Cursor, Copilot). Always inferred; `status` stays `idle`. |
| `external_turn_changed`: `{ type, conversationId, externalTurn }` | WebSocket | That value changed while the process kept running. Same shape as the row, `null` included. |

All additive: a client that ignores them behaves as before.

## How the transition frames are produced

Discovery only runs on request, with a 15 s cache (`refreshDiscovery`).
Each sweep is compared with the previous one and the difference is pushed; the first sweep after boot announces nothing because it has nothing to compare against.
While at least one WebSocket client is connected, `StreamerServer` runs a sweep every `DISCOVERY_SWEEP_MS` (15 s) so an exit is pushed even when no client asks.
With no client connected the timer does no work.

Scans can overlap, because terminate and adopt make their own.
Each is numbered when it starts, and one that finishes after a later-started scan was applied is dropped, so an older reading never replaces a newer one.
Terminating a session sends `gone` at once, unless another process still runs the same conversation, and a scan that began before the process died leaves that process out, so it cannot bring the row back.

`external_turn_changed` comes from the same comparison, so it can trail the agent by up to 15 s.
It is sent when `state` changes, or when the same state has newer evidence (one turn ended and another started between two sweeps).
A reading dated by the sweep itself (a Codex screen, an `unknown`) moves every time, so its time alone never sends a frame.
It is not sent when the process appears or exits: on `processLiveness: "alive"` a client refetches the list, and the new row already carries `externalTurn`.
A client that missed a frame gets the current value from the next session list.

## How a plain `cursor-agent` is identified

A `cursor-agent` started without `--resume <id>` names no conversation in argv.
Cursor keeps no per-session record, so discovery asks `lsof` which chat database the pid holds open: `~/.cursor/chats/<md5 of cwd>/<chat id>/store.db` (`services/sessions/cursorChatProbe.ts`).
The chat id is also the transcript name under `~/.cursor/projects`, which is the conversation id the scanner indexes.
An id in argv wins over the open database.
The files under `~/.local/share/cursor-agent/versions/<version>/.running/` are not read: they hold a command name and a start time, and no chat id.

Verified on cursor-agent 2026.12.04 on macOS.
The database was held from the first prompt through idle, and at once on `--resume <id>` or `--continue`.
`/new-chat` closed it, and `kill -9` left nothing to read because the lookup only asks about live processes.

Not covered:

- A fresh chat (a new session, or after `/new-chat`) has no database until its first prompt, so the process is not listed.
- Two chat databases open in one process give no id.
- Windows has no `lsof`, so only an id in argv works there; Linux is untested.
- A process started with `--resume <id>` that switches chats inside the TUI is still reported under the argv id.
- Cursor's layout is undocumented, so another version may need this checked again.

## What it does not cover

A process with no conversation id never produces a frame: Cursor in the cases above, and Copilot without an id in argv.
Provider session records for Copilot are tracked in issue 1052.
