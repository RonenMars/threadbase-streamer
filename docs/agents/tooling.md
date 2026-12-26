# Agent tooling

Everything on this page is optional. None of it is needed to build, test, or contribute to Threadbase Streamer — it is the AI-assistant tooling this repo expects, declared in config so your agent can pick it up instead of you wiring it by hand.

## Claude Code

Project-specific skills under `.claude/skills/` load without installation: local deployment, menubar deployment, auto-updater setup, Cloudflare tunnel setup, and the streamer halves of adding a provider (`add-provider-streamer`) and of landing open PRs in QA-gated batches (`integration-by-batches-streamer`, also callable as `threadwave-streamer`; both Claude Code only). Generic Git, verification, package ownership, and registry workflows belong in user-level tooling or repository documentation instead of the project skill catalog.

### Shared Threadbase skills

`add-provider` and `integration-by-batches` are shared with the other Threadbase repositories, so they live in the `threadbase-skills` plugin of the `threadbase` marketplace rather than here. The `-streamer` skills above assume they are installed. Install them once per machine:

```
/plugin marketplace add RonenMars/threadbase
/plugin install threadbase-skills@threadbase
```

They load as `threadbase-skills:add-provider` and `threadbase-skills:integration-by-batches`.

## Codex

Codex discovers the same four operational workflows, plus the three shared skills, from `.agents/skills/`. The shared three are a byte-for-byte mirror of the plugin at a pinned umbrella commit; `.github/workflows/shared-skills.yml` fails if they differ. To adopt a newer plugin, run `scripts/sync-agents-skills.sh .agents/skills` from an umbrella checkout and move the pin in that workflow in the same PR. Keep general-purpose plugins and skills at user scope so this repository does not enlarge every session's initial skill catalog.

## Other agents

Cursor reads `AGENTS.md` natively, and `.cursor/rules/*.mdc` carries the short form of guidance that would otherwise reach only Claude Code and Codex — currently one rule, `dependency-bumps.mdc`. Those rules are pointers, not a third copy: the canonical text stays in `docs/`, because three hand-maintained copies of the same paragraph drift.

Copilot and the rest read none of the files above — the remaining formats are Claude Code's and Codex's own. This page is the whole handoff; equivalent optional tooling in another runtime is fine.

This repository registers no marketplace or plugin itself; the shared skills above are installed by the user.

## Threadbase MCP server

`tb-streamer mcp` runs an MCP server over stdio, so an agent can see the sessions on this machine, and a Claude Code session can hand itself over to Threadbase.
It is a separate process the MCP client launches; it calls the streamer that is already running, over loopback, with the local API key.
Start the streamer first (`tb-streamer serve`); the other REST endpoints it wraps are in [docs/api-reference.md](../api-reference.md).

### Setup

Every client launches the same command, `tb-streamer mcp`.
The server is called `threadbase` below; any name works.

- **Claude Code:** `claude mcp add --scope user threadbase -- tb-streamer mcp`
- **Codex:** `codex mcp add threadbase -- tb-streamer mcp`, or in `~/.codex/config.toml`:
  ```toml
  [mcp_servers.threadbase]
  command = "tb-streamer"
  args = ["mcp"]
  ```
- **Cursor:** in `~/.cursor/mcp.json` (global) or `.cursor/mcp.json` (project):
  ```json
  { "mcpServers": { "threadbase": { "type": "stdio", "command": "tb-streamer", "args": ["mcp"] } } }
  ```
- **Copilot in VS Code:** in `.vscode/mcp.json`:
  ```json
  { "servers": { "threadbase": { "type": "stdio", "command": "tb-streamer", "args": ["mcp"] } } }
  ```
- **Copilot CLI:** `copilot mcp add threadbase -- tb-streamer mcp`, which writes to `~/.copilot/mcp-config.json`.

Some clients do not use your shell's `PATH`, so use an absolute path if `tb-streamer` is not found.

### Port

The server finds the streamer on `--port`, then `THREADBASE_PORT`, then 8766.
To pass it, add `--port <n>` after `mcp`, or set the variable in the client's `env`.
`--host` defaults to `127.0.0.1` and only accepts a loopback address.

### From another machine

The streamer can serve the same tools over HTTP at `/mcp`, so an agent on another machine can use them without `tb-streamer` installed there.
Only [`handoff_to_threadbase`](#tools) works differently there: it takes the session's id.
It is off by default.
Turn it on with `THREADBASE_FEATURE_REMOTE_MCP=1`, `--feature remoteMcp=true`, or `feature_flags: {"remoteMcp":true}` in `server.yaml`, then restart the streamer.

The URL is the streamer's own address plus `/mcp`: `http://<lan-ip>:8766/mcp` on the LAN or a tailnet, or `https://tb.example.com/mcp` behind a tunnel ([remote access](../guides/remote-access/README.md)).
Plain `http` sends the key in the clear, so use it only on a network you trust.
Every request needs `Authorization: Bearer <api-key>`, the same key as the rest of the API; without it the answer is 401.

Put the key in an environment variable on the client machine (`THREADBASE_API_KEY` below; any name works) so it stays out of the config file.

- **Claude Code:** in `.mcp.json` (project):
  ```json
  {
    "mcpServers": {
      "threadbase": {
        "type": "http",
        "url": "https://tb.example.com/mcp",
        "headers": { "Authorization": "Bearer ${THREADBASE_API_KEY}" }
      }
    }
  }
  ```
  Claude Code asks you to approve a project server the first time.
  Or for every project, which stores the key itself in your user config:
  `claude mcp add --scope user --transport http threadbase https://tb.example.com/mcp --header "Authorization: Bearer <api-key>"`
- **Codex:** `codex mcp add threadbase --url https://tb.example.com/mcp --bearer-token-env-var THREADBASE_API_KEY`, or in `~/.codex/config.toml`:
  ```toml
  [mcp_servers.threadbase]
  url = "https://tb.example.com/mcp"
  bearer_token_env_var = "THREADBASE_API_KEY"
  ```
- **Cursor:** in `~/.cursor/mcp.json` (global) or `.cursor/mcp.json` (project):
  ```json
  {
    "mcpServers": {
      "threadbase": {
        "url": "https://tb.example.com/mcp",
        "headers": { "Authorization": "Bearer ${env:THREADBASE_API_KEY}" }
      }
    }
  }
  ```

How it behaves:

- It is stateless Streamable HTTP: `POST` only, no session id, and `GET` and `DELETE` answer 405.
- A paired device's token works in place of the API key, and each tool call then runs under that device's own permissions.
  A device paired as read-only can use every tool but `start_session` and `handoff_to_threadbase`, which need `session:control`.
  A device that has paired with end-to-end encryption is refused in the clear with 426, here as everywhere else, so use the API key.
- It is not served over the end-to-end-encrypted envelope (501 `MCP_E2EE_UNSUPPORTED`), and so not through the Threadbase relay either: no MCP client speaks that envelope.
- A login page in front of the tunnel (Cloudflare Access) refuses the request before it reaches the streamer, so the client must also get past that gate.

#### Over SSH instead

If you already have SSH access to the streamer's machine, you can skip `/mcp` and run the stdio server there through SSH.
Use `ssh <host> tb-streamer mcp` wherever a client on this page takes the command.
Add it on the machine the agent runs on, not on the streamer's machine:

```sh
claude mcp add --scope user threadbase-remote -- ssh myserver tb-streamer mcp
codex mcp add threadbase-remote -- ssh myserver tb-streamer mcp
```

In a JSON config (Cursor, Copilot), each word is its own argument:

```json
{ "mcpServers": { "threadbase-remote": { "type": "stdio", "command": "ssh", "args": ["myserver", "tb-streamer", "mcp"] } } }
```

Copilot in VS Code names the top-level key `servers`, as in [Setup](#setup).

- It needs no feature flag and no API key on the client machine, and it works with a streamer that listens only on loopback.
- SSH must connect without prompting, so accept the host key once by hand and load a passphrase-protected key into your SSH agent.
- A non-interactive SSH session can have a shorter `PATH` than your shell, so use the full path to `tb-streamer` if it is not found.
- The streamer's machine can run Windows: this was tested against Windows OpenSSH Server with PowerShell as its default shell.
- The connection carries the MCP protocol on stdout, so a remote shell profile that prints at login breaks it; SSH's own warnings go to stderr and do no harm.
- The tools are the ones the remote `tb-streamer` version has, which can be fewer than the list below.
- The SSH key usually gives the client a full shell on the streamer's machine, not only these tools, so use `/mcp` with a read-only device's token when the client should only read.

### Tools

Every result is one text block.
Every tool returns JSON except `tail_terminal`, which returns the terminal lines as plain text.

- `streamer_info`: no inputs.
  Returns `{ reachable: true, version, providers: [{ name, available, version }] }`, where `available` means that provider's CLI is installed and `version` is null when it is not known.
- `list_sessions`: the sessions the streamer knows about, Threadbase-owned and External alike, newest started first.
  - Inputs, all optional and combined with AND: `project` (string, matches the project name or path), `provider` (`claude-code`, `codex-cli`, `cursor`, `copilot`), `status` (`running`, `waiting_input`, `idle`), `needsYou` (boolean), `limit` (integer 1-100, default 20) and `cursor` (string).
  - Returns `{ sessions, nextCursor }`.
    Pass `nextCursor` back as `cursor` for the next page; it is null when there is none, and a page can be short or empty while it is still set.
  - Each session is `{ id, name, provider, projectName, projectPath, status, needsYou, ownership, lastActivityAt }`.
    `name` and `lastActivityAt` (ISO time) can be null, `needsYou` means a question or permission prompt is waiting on the user, and `ownership` is `threadbase` or `external`.
  - `on_hold` never appears: it marks a resumable conversation, which the sessions route does not list.
- `read_conversation`: one session's messages, newest first.
  - Inputs: `id` (string, required), `limit` (integer 1-100, default 20) and `before_index` (integer, 0 or more).
  - Returns `{ messages: [{ role, text }], next_before_index }`.
    Pass `next_before_index` back as `before_index` for the next older page; it is null when there is nothing older.
  - Tool calls, tool results and messages with no text are dropped after the page is cut, so a page can be short or empty while `next_before_index` is non-null; keep paging until it is null.
  - An unknown id is the error `Session not found: <id>.`
- `tail_terminal`: the last rendered lines of a live session's terminal, as they appear on screen.
  - Inputs: `sessionId` (string, required) and `lines` (integer 1-500, default 50).
  - Returns the lines joined with newlines, or `(the terminal has produced no output yet)`.
  - An External session, or one that is not `running` or `waiting_input`, returns `Session is not live: it has no running terminal to tail.` as a normal result.
    An unknown id is the error `Session not found.`
  - It reads `GET /api/sessions/:id/output?lines=N`.
    That `lines` mode is additive: without it the route still returns the raw `{ output }` buffer, unchanged.
- `search_conversations`: full-text search across past conversations of every provider, best match first.
  - Inputs: `q` (string, required, at most 256 characters), `provider`, `project` (a project path), `limit` (integer 1-200, default 20) and `cursor` (string).
  - Returns `{ results: [{ id, name, provider, projectPath, lastActivityAt, snippets }], nextCursor }`; `id` works with `read_conversation`.
  - It reads `GET /api/search`.
- `list_projects`: projects with conversations, most recently active first.
  - Inputs: `limit` (integer 1-500, default 50) and `cursor` (string).
  - Returns `{ projects: [{ name, path, conversationCount, liveExternalSessions, lastActivityAt }], nextCursor }`.
  - It reads `GET /api/projects/summary`.
- `wait_for_turn`: waits until a session finishes its turn, goes idle, or needs the user.
  - Inputs: `sessionId` (string, required) and `timeoutSeconds` (integer 1-600, default 55, which stays under the 60 s request timeout many MCP clients apply).
  - Returns `{ outcome, session }`, where `outcome` is `needs_you`, `waiting_input`, `idle`, `unknown` or `timeout`, and `session` has the `list_sessions` shape.
    `needs_you` wins when a prompt is open on a settled turn; `timeout` is a normal result, so call again to keep waiting.
  - An External session's `status` is always `idle`, so the tool reads the turn state its own CLI reports instead, which can be about 15 s old.
    `unknown` means that state cannot be seen (Cursor and Copilot never report one); it is returned at once, because waiting would not change it.
  - It polls `GET /api/sessions/:id` once a second (every 5 s for an External session) and stops when the client cancels the call. An unknown id is the error `Session not found.`
- `start_session`: starts a **new** managed session and submits its first prompt in the same call.
  - Inputs: `path` (string, required), `provider` (`claude-code` | `codex-cli` | `cursor` | `copilot`, required), `prompt` (string, required) and `name` (string, optional).
  - It calls `POST /api/sessions/start` with `{ path, provider }` only — never resume, never `additionalPaths` (Cursor and Copilot refuse those).
  - Copilot (and a 202 start) is attachable before the TUI will take composer text, so the tool waits until `waiting_input` with no open card, then `POST /api/sessions/:id/input` with `{ input: prompt }`.
    An optional `name` is `PATCH /api/sessions/:id/name`.
  - Returns `{ id, status, projectPath }`. After it returns, call `wait_for_turn` with `id`.
  - It does not resume an existing Claude or Codex conversation; that would keep writing the original chat.
  - It is not read-only (`readOnlyHint: false`, `destructiveHint: true`), so Claude Code asks for permission before running it, except in auto or bypass permission mode.
  - A read-only device is refused with `MISSING_CAPABILITY`. An open card, a boot that never settles, or a session that exits before the prompt, come back as one-line tool errors that name the session id when one exists.
- `handoff_to_threadbase`: hands the calling Claude Code session over to Threadbase, to continue it on the phone.
  - Over stdio it has no inputs: the session identifies itself by walking up from the MCP server to the first process with a `~/.claude/sessions/<pid>.json` entry.
    Anything else (another agent, Windows) is refused before any request.
  - Over `/mcp` it takes `sessionId` (string, required), because the server there is the streamer and cannot tell which session is calling.
    It hands over any External Claude Code session on the streamer's machine, Windows included, and refuses every other session.
    It sends `acceptIdle: true` as well, so a session that is already idle is taken over within seconds.
  - It calls `POST /api/sessions/:id/adopt-after-turn` with `{ pid }` and returns `{ scheduled: true, sessionId, instruction }` at once.
    The streamer waits until that registry entry reads `idle` after the request, for 2 s, then adopts it: the terminal `claude` is terminated and the same conversation resumes as a Threadbase session.
    A question card keeps the wait going, a turn that has not ended in 10 minutes drops the job, and either way the terminal keeps running.
  - The adopted session is resumed with the server's own Claude flags, not the terminal's CLI flags or `--add-dir` directories.
  - Refusals (already managed, no turn state in this Claude Code version, not yet discovered, project directory gone) come back as one-line tool errors; a streamer without the route says it is too old.
  - It is not read-only (`destructiveHint: true`), so Claude Code asks for permission before running it, except in auto or bypass permission mode.
  - Claude Code also lists it as the slash command `/mcp__threadbase__handoff_to_threadbase`, an MCP prompt that asks the agent to call the tool. Only the stdio server offers that prompt.

### Notes

- Every tool but `start_session` and `handoff_to_threadbase` is read-only.
  `start_session` creates a new session and sends its first prompt; the handoff stops only one terminal session: over stdio the one that calls it, over `/mcp` the one it names.
- Results carry conversation and terminal content unredacted, so the MCP client sees whatever your sessions contain.
- The stdio server reads the key from the existing local config and never creates one; if it is missing, run `tb-streamer set-key`.
- Sessions Threadbase did not start are "External".
- A provider with no live control is "View only".
- Errors (streamer not running, key missing or rejected, unknown session) come back as one-line tool errors; a session that is not live is a normal `tail_terminal` result.
