# Feature flags

Booleans that gate streamer behaviour that is not ready to be unconditional. They are **not** Claude CLI flags (`claude_flags:` / `--claude-flag`).

The registry is the `FEATURE_FLAGS` object in `src/feature-flags.ts`. Each key is the flag's stable id.

## Ids

`--feature` and `feature_flags:` in `~/.threadbase/server.yaml` use the **object keys**, camelCase:

```yaml
feature_flags: {"ptyHost":true,"sessionRehydration":false}
```

```bash
tb-streamer serve --feature ptyHost=true --feature liveActivityPush=true
```

Those keys are **not** the env var names. This does nothing (unknown key, dropped with a warning):

```yaml
feature_flags: {"THREADBASE_FEATURE_PTY_HOST":true}
```

Snake_case (`pty_host`) is also unknown. Current ids: `subagentSessions`, `codexSystemPrompt`, `sessionRehydration`, `liveActivityPush`, `e2ee`, `accessProbe`, `relay`, `unrestrictedBrowse`, `ptyHost`, `peerMessaging`, `remoteMcp`. `GET /api/config/feature-flags` `registry[].id` is the same list.

## Provider-created child sessions

`subagentSessions` defaults to `false`: Claude Code sidechains and Codex thread-spawn children are excluded from conversation/session lists, search, summaries, and direct detail/resume/control requests.
Set `THREADBASE_FEATURE_SUBAGENT_SESSIONS=true`, pass `--feature subagentSessions=true`, or set `feature_flags: {"subagentSessions": true}` in YAML to include them.
The existing precedence applies: environment, CLI, YAML, then registry default; restart to apply a change.
This does not change `THREADBASE_INCLUDE_AGENTS` or `THREADBASE_AGENT_ENTRYPOINTS`, which classify SDK/editor entrypoints.
Child identities remain independent and expose `isSubagent` and `parentConversationId`.

Normal lists exclude histories whose completed parse found no renderable messages, regardless of this flag.
Unclassified migration rows remain visible until scanned.
`has_messages` records presence, while `message_count` remains display/pagination metadata; presence does not establish an exact count.

## `unrestrictedBrowse` — drop the browse-root boundary

Off by default. By default every path a client names (`/api/browse`, `/api/browse/mkdir`, session start and resume, `additionalPaths`, pinned folders) must resolve under `browse_root`, and each spawned session is told to stay inside it.
Turn the flag on and all of that stops: `..` and absolute paths may leave the root, any directory on the machine can be listed, created, pinned, or used as a session's working or extra directory, and the "project boundary" sentence is no longer added to the session's system prompt.

Turn it on with `THREADBASE_FEATURE_UNRESTRICTED_BROWSE=1`, `--feature unrestrictedBrowse=true`, or `feature_flags: {"unrestrictedBrowse":true}`; restart to apply.
`browse_root` must still be set: relative paths resolve against it, and with no root the endpoints still answer 403 `BROWSE_ROOT_NOT_SET`.
A path must still exist (a missing one is 404), and a bare single-segment absolute path such as `/tmp` is still read as relative to the root, because the mobile browse tree sends `/projectA` that way; send `/tmp/` with a second segment, or `../../tmp`, to leave it.

Anyone holding the API key or a paired device can then read the file tree and start agents anywhere, so keep it off on a streamer reachable through a tunnel unless that is intended.

## `remoteMcp` — serve the MCP tools over HTTP

Off by default. Turn it on and the streamer serves the tools of `tb-streamer mcp` at `/mcp`, so an agent on another machine can list sessions and read conversations and terminals.
Two tools are not read-only: `start_session` starts a new managed session and submits its first prompt, and `handoff_to_threadbase` closes a terminal Claude Code session and continues it in Threadbase. A read-only device cannot use either.
It needs the same API key as the rest of the API and opens no new port; with the flag off, `/mcp` is an unknown route.
Results are not redacted, so whoever holds the key reads whatever your sessions contain.

Turn it on with `THREADBASE_FEATURE_REMOTE_MCP=1`, `--feature remoteMcp=true`, or `feature_flags: {"remoteMcp":true}`; restart to apply.
Client setup: [docs/agents/tooling.md](../agents/tooling.md#from-another-machine).

## `accessProbe` — on by default, and why

Most flags default off. This one defaults **on** because it costs one HTTP request at boot and catches a failure that is otherwise silent and expensive.

A sealed request carries no `Authorization` header — that is what the envelope is for — so an interactive Cloudflare Access application in front of this server refuses it at the edge, before the tunnel. The device then reports that *pairing failed and the server did not finish the handshake*, blaming a server that never saw the request. Measured on hardware (2026-09-02): with Access on a tunnelled streamer, `POST /api/e2ee/open` never arrives and pairing fails closed; with Access bypassed, the same phone paired and ran sealed WebSocket and REST traffic through the same tunnel.

So at boot, when `e2ee` is on and a public URL is configured, the streamer asks its own public URL what an unauthenticated device would get. If a Cloudflare Access login answers, it warns — console and JSON log, `event: "access.gate_detected"` — naming the gate host and the two remedies. It never blocks the boot, never retries, and says nothing when the public URL is merely unreachable.

Turn it off with `--feature accessProbe=false`, `THREADBASE_FEATURE_ACCESS_PROBE=0`, or `feature_flags: {"accessProbe":false}`.

Optional: if `~/.threadbase/server.yaml` carries

```yaml
access_service_token: {"client_id":"…","client_secret":"…"}
```

the probe repeats the request with those Cloudflare service-token headers and reports whether they satisfy the gate. A malformed line costs that second half only; the gate is still detected.

## Env vars

Each flag has a `THREADBASE_FEATURE_*` variable (`FEATURE_FLAGS.<id>.env`). Env is the highest real source, so it works on a supervised instance whose argv is fixed. Truthy: `1` / `true` / `yes` / `on`. Falsy: `0` / `false` / `no` / `off` / `""`. Unset means "defer to `--feature`, then yaml, then the registry default."

See [env.example](../env.example).

## Resolution

Once, at boot. Precedence, highest first: legacy `codexSystemPromptEnabled` override → env → `--feature` → `feature_flags:` → registry default.

- YAML: unknown ids and non-booleans are dropped; the process still boots.
- CLI: an unknown id or a non-boolean value stops the boot with a message listing the known keys.

`GET /api/config/feature-flags` returns `{ registry, values, sources }` (read-only; no PUT). `sources` names which rung won.

What each flag gates: `CLAUDE.md` § Feature flags.
