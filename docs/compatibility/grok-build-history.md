# Grok Build history integration (PR B)

Scanner source of truth: `@threadbase-sh/scanner@0.30.1` ([threadbase-scanner#153](https://github.com/RonenMars/threadbase-scanner/pull/153) in 0.30.0). That release exports `parseGrokJsonlLine`, `parseGrokConversation`, `grokRoots`, and `GROK_BUILD_PROVIDER`.

## Scanner handoff (verified in the PR worktree)

- **Wire name:** `grok-build` (Cursor stays `cursor` / `cursor-cli`)
- **Scan:** `scan({ providers: ['grok-build'], grokRoots: [abs] })`. `grokRoots` must be absolute. Empty array disables. No home-wide default inside the scanner.
- **2.x layout:** `$GROK_HOME/agent-host/projects/<slug>/agent-transcripts/<id>/<id>.jsonl` (Cursor envelope). Sidecar title/cwd: `$GROK_HOME/agent-host/sessions/<id>/meta.json`.
- **1.x leftover:** `$GROK_HOME/sessions/<encoded-cwd>/<id>/updates.jsonl`. `chat_history.jsonl` is not indexed.
- **Exports:** `GrokBuildProvider`, `parseGrokJsonlLine` (2.x only; ACP lines return null), `parseGrokConversation` (2.x + ACP), `grokNameSlotsFor`
- **Cursor exclusion:** Cursor discovery skips paths containing `/agent-host/`
- **Provenance:** native Grok, not a Cursor import. Do not set `isImportedFromCursor` on these rows.

Streamer default `grokRoots` is `[process.env.GROK_HOME || ~/.grok]`. Tests and `HOST_ISOLATION` pass `[]`.

## Streamer wiring (this slice)

1. `ServerConfig.grokRoots`, `ScannerManagerDeps.grokRoots`, `codexScanOpts()` includes `grok-build`.
2. `listen()` watches `listGrokTranscriptWatchDirs` only (project `agent-transcripts` folders + leftover `sessions/`). Not `watchForJsonl` / `watchForCursorTranscript`.
3. `classifyConversationFile` / `lineParserFor` treat `agent-host` + `agent-transcripts` as `grok-build` **before** the Cursor path rule.
4. Live bind: `watchForGrokTranscript` looks up the explicit `--session-id` under `grokRoots` on start, resume, fork, and adopt. Live start still works when `grokRoots: []` (no bind, PTY unchanged).
5. Conversation lookup uses the scanner index / `getConversationsBySessionId`, not reconstructed Cursor paths. A leftover `updates.jsonl` matches by parent directory, not filename stem.

This slice pins `@threadbase-sh/scanner` to `^0.30.1`.
