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

A process found only by command line (Cursor and Copilot without an id in argv) has no conversation id, so it never produces a frame.
Provider session records for those agents are tracked in issue 1052.
