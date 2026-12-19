# Grok Build (`grok-build`) — live contract

Wire identifier: **`grok-build`**. Display label: **Grok Build**. CLI argv[0]: **`grok`**.

This is the live PTY slice. History indexing is a later scanner + streamer PR. Do not treat Grok Build as Cursor: `cursor` / `cursor-cli` stay Cursor, including when the vendor binary is unified (`agent` and `grok` can be the same `agent-host` file).

## Availability

`GET /api/providers` includes `name: "grok-build"`.

| Situation | `available` | Typical warning |
|---|---|---|
| Native Grok Build CLI found | `true` | `version_unverified` until a TUI/transcript fixture is captured |
| CLI missing, or only `@vibe-kit/grok-cli` on PATH | `false` | `provider_not_found` |
| `grok_build_executable` in `server.yaml` is unusable | start 503 | `PROVIDER_EXECUTABLE_INVALID` |

Resolution prefers `/opt/homebrew/bin/grok`, `/usr/local/bin/grok`, `~/.local/bin/grok`, `~/.grok/bin/agent-host`, then PATH, skipping Node shebang / `@vibe-kit/grok-cli`. Cursor still prefers `cursor-agent` then `agent`. Pin with:

```yaml
grok_build_executable: /absolute/path/to/grok
```

Missing CLI: start/resume/adopt/fork answer **503** `{ error, code: "PROVIDER_NOT_INSTALLED" }`. An unknown name is **400** Invalid provider, not Claude.

Inspected locally: Homebrew `grok 2.0.25 (d45bc0d81417, public 1.0.116) [unified]`. That version is **not** in `VERIFIED_AGAINST.captured`.

## Capabilities (`GET /api/providers` → `capabilities`)

```json
{
  "freshSessionId": "explicit",
  "resume": "native",
  "systemPrompt": "flag",
  "structuredQuestions": false,
  "permissionGates": false,
  "liveControl": true,
  "multiDirectory": true
}
```

Honest live-v1: raw terminal, no question cards, no permission-gate scraper. Do not auto-approve (`--always-approve` is never passed). Boot readiness is an 8s fallback, not a captured TUI marker. `statusSource` is `timeout-fallback` / `submit-stale` / `user-input`, not `turn-signal`, so waiting-for-input push does not fire on a guessed settle.

## Start / resume / fork

`POST /api/sessions/start`

```json
{ "path": "relative/or/absolute-under-browse-root", "provider": "grok-build" }
```

Optional: `systemPrompt`, `additionalPaths` (max 8, browse-root resolved). Server-wide Claude `model`/`effort`/`permissionMode` defaults are **not** injected (same as Copilot), because those defaults are Claude-shaped (`sonnet`). The runner will pass `--model` / `--reasoning-effort` / `--permission-mode` only if those fields are on the spawn options.

Answers **200** with the session immediately (PTY attachable). Does not wait for `session_ready`. Does **not** attach Claude JSONL or Cursor `agent-transcripts` watchers.

`POST /api/sessions/resume` with `{ "conversationId": "<uuid>" }` uses `grok --cwd <dir> --resume <id>`. Native resume from `--session-id` / `--resume` ids. `force` does not mean a Codex-style writer lock; Grok Build has no `CODEX_SESSION_ACTIVE` path.

`POST /api/sessions/:id/fork` is supported (`grok --fork <id>`). Old mobile that only offers fork for Codex can keep doing that; this server will 200/201 a Grok Build fork. Other providers still 501 `UNSUPPORTED_PROVIDER`.

Spawn argv (fresh): `grok --cwd <project> --session-id <uuid> [--system-prompt …] [--add-dir …]`. Never `--workspace`, `--trust`, or `--always-approve`.

## Old servers / old mobile

- A streamer without this name: start with `provider: "grok-build"` is **400** Invalid provider.
- Mobile without this name: ignore the extra `/api/providers` entry (additive). Do not relabel Cursor chips or history as Grok Build.
- History: `GET /api/conversations?provider=grok-build` lists vendor history when `grokRoots` is set (default `GROK_HOME` or `~/.grok`). Requires `@threadbase-sh/scanner` `^0.30.1`. `grokRoots: []` disables indexing; live start/resume still work. See [grok-build-history.md](grok-build-history.md).

## Unsupported in live v1

Structured questions, permission cards, turn-signal “finished” push, Cursor `cursorRoots` binding, Claude JSONL watching. TUI trust/login screens are raw terminal. Do not send `provider: "cursor"` expecting Grok Build flags.
