# Adding a Provider

How to add support for a new agent CLI, and how to keep an existing one working when its vendor changes something.

Agent workflow for *this* repo: [`.claude/skills/add-provider-streamer/SKILL.md`](../../.claude/skills/add-provider-streamer/SKILL.md), beside the shared `threadbase-skills:add-provider` ([install](../agents/tooling.md)). The phone half is `threadbase-mobile` `.claude/skills/add-provider/`; history indexing is `threadbase-scanner` `.claude/skills/add-provider/`. The three `ProviderName` unions are not linked. Changing the streamer, mobile or scanner skill's steps means checking the other two in the same change set; the shared core travels through the plugin.

Background and rationale: [`docs/architecture/2026-07-24-provider-compatibility.md`](../architecture/2026-07-24-provider-compatibility.md).

---

## What a provider integration consists of

Two halves, deliberately separate:

- **`SessionRunner`** (`src/types.ts`) — the behavioural half. How to spawn the CLI, write input, read output, and tear it down. Implemented by `PTYManager` (Claude Code) and `CodexPtyRunner` (Codex).
- **`ProviderAdapter`** (`src/services/providers/capabilities.ts`) — the descriptive half. What the provider supports, which versions it has been verified against, and how to classify a line of its native history.

Registration happens in `LiveSessionManager` (`src/live-session-manager.ts`), whose `Map<ProviderName, SessionRunner>` is the runner registry.

---

## Steps

### 1. Add the provider name

`src/providers.ts` declares `ProviderName`. Note that `@threadbase-sh/scanner` declares its **own** copy of this union for history indexing — the two are not linked, so if the provider also needs bulk history scanning, the scanner must learn about it separately.

### 2. Declare capabilities

Add a `ProviderCapabilities` entry in `src/services/providers/capabilities.ts` and wire it into `capabilitiesFor`.

Every field must reflect what the runner *actually does*, not what would be convenient:

| Field | Ask |
|---|---|
| `freshSessionId` | Can we pass an id in (`explicit`), or does the CLI create its own and we discover it after (`late-bound`)? |
| `resume` | Can the CLI replay a prior transcript from an id? |
| `systemPrompt` | A dedicated flag, a positional argument, or unsupported? |
| `structuredQuestions` | Can we parse its question menus into cards? |
| `permissionGates` | Can we detect and programmatically answer its permission/trust prompts? |
| `liveControl` | Can we send input at all, or is this read-only observation? |

`__tests__/provider-capabilities.test.ts` anchors each declaration to the code implementing it. Add cases there — a capability table that drifts from its runner is worse than none, because clients hide and show actions based on it.

If the provider offers no semantic support at all, declare `GENERIC_TERMINAL_CAPABILITIES`. Streaming raw bytes and admitting we understand nothing is a legitimate, honest integration. Asserting capabilities we cannot deliver is not.

### 3. Implement line classification

Return a `NormalizeResult` for each native-history line:

- `message` — renderable chat, normalized to the client-facing shape.
- `ignored` — recognized, deliberately not rendered (headers, duplicate envelopes, injected context).
- `unknown` — **not recognized**.

The `ignored` / `unknown` split is the point. Never collapse them. An `unknown` result means the provider emitted something this adapter has never seen, which is a compatibility signal; an `ignored` result is a decision we made on purpose. Historically both were `null`, so a provider schema change rendered an empty conversation with no error anywhere — indistinguishable from a session that genuinely had no messages.

`src/utils/codexConversationLine.ts` is the worked example.

### 4. Capture a versioned fixture

```
__tests__/fixtures/providers/<provider>/<version>/
  manifest.json
  <capture>.jsonl
```

The manifest records `provider`, `providerVersion`, `capturedAt`, `sanitized`, and `envelopeTypes`. `__tests__/provider-fixtures.test.ts` asserts the directory name against the version the capture carries **in its own payload** — `cli_version` for Codex, `version` for Claude — so a fixture cannot claim a provenance it does not have.

**Sanitize real captures.** Transcripts contain user prompts, file contents, and absolute paths. Replace free-text payloads and normalize paths; the fixture exists to pin envelope *shape*, not content. A test verifies the scrub rather than trusting the manifest's claim about it.

Then add the version to `VERIFIED_AGAINST` in `src/services/providers/providerHealth.ts`.

**Capture the terminal too.** The transcript fixture pins what the CLI writes to disk; turn signals, gates and question cards exist only on screen. `scripts/capture-pty.ts` records a real CLI under the runners' PTY size and a launchd-like environment into `__tests__/fixtures/turn-signals/<provider>-<version>-<what>.json`: raw chunks with their timing, named marks, and the scenario that produced it, so the fixture can be re-recorded on the next build. Run the CLI in a neutral scratch directory (`/tmp/tb-capture-…`), because most CLIs paint their working directory; the script refuses a capture that contains the local user name or home path. Format a new fixture with `npx biome format --write __tests__/fixtures/turn-signals/`, or `Lint` fails on it. Pin what a detector will rely on in `__tests__/pty-capture-fixtures.test.ts`, from the rendered screen at a mark, never from a printed view.

### 5. Register the runner

Add the `SessionRunner` implementation to the `LiveSessionManager` map. Unknown providers throw a 501 from `assertSupportedProvider`.

### 6. History indexing (separate PR, after scanner publish)

Bulk history is `@threadbase-sh/scanner`, not this framework. After the scanner package ships the new `ScannerProvider`:

1. Bump `@threadbase-sh/scanner` (do **not** fold this into the live-runner PR).
2. Pass the new name in `ScannerManager.codexScanOpts()` `providers`, plus a `*Roots` field on `ServerConfig` / `ScannerManagerDeps` (mirror `codexRoots`).
3. Default a root only when the vendor path is stable. Cursor: `~/.cursor/projects`. Empty array disables.
4. Watch those roots in `listen()` via `fileWatcher.watchDirectory` so externally written JSONL invalidates the index. That is **directory discovery**, not a live-PTY transcript bind — do not attach Claude's `watchForJsonl` to another provider's layout.
5. Teach `classifyConversationFile` / `lineParserFor` the new line shape so cache rows and REST detail use the same parser as the scanner.
6. Persist scanner import flags on `conversation_meta` when a file can be a copy of another provider (Cursor: `isImportedFromClaude` / `isImportedFromCodex`). `isImportedFromCursor` is reserved. Additive on the list API (`019_add_import_provenance.sql`).

Worked example: `cursor` live runner is PR #892 (shipped as `cursor-cli`; the wire name is now `cursor`, with `cursor-cli` accepted as an alias). History indexing is the scanner `cursorRoots` follow-up (`CursorProvider` + streamer `cursorRoots`).

`grok-build` is a separate live runner (`GrokBuildPtyRunner`, CLI `grok`). Do not reuse Cursor `--workspace`/`--trust` or Cursor transcript watching. History (`GROK_HOME`, default `~/.grok`) is indexed by `@threadbase-sh/scanner` `^0.30.1`; see [grok-build.md](grok-build.md).

`muse` has no PTY: `MuseRunner` drives `muse serve` over JSON-RPC, like the Codex app-server runner. Copy it, not a PTY runner, when a CLI offers a structured protocol. Its history is not indexed yet; see [muse.md](muse.md).

`copilot` follows the same path: scanner `CopilotProvider` + streamer `copilotRoots`, default `$COPILOT_HOME/session-state` (`~/.copilot/session-state`). Lines are `{ type, data, id, timestamp, parentId }` in `<root>/<sessionId>/events.jsonl`; `user.message` and `assistant.message` are the only chat events, and the classifier recognises the file by that path.

### 7. Verify

```bash
npx vitest run __tests__/provider-capabilities.test.ts \
               __tests__/provider-fixtures.test.ts \
               __tests__/provider-health.test.ts
curl -H "Authorization: Bearer $KEY" localhost:8766/api/providers
```

---

## When a provider changes under you

The usual symptom is a session that never reaches `waiting_input`, a gate that never renders, or a conversation that comes back empty.

1. **Check `/api/providers`.** A `version_unverified` warning means the installed build is outside the range we hold fixtures for — the first thing to rule in or out.
2. **Look for `unknown` classifications.** They mean the history schema moved. Capture a fixture from the new version and extend the adapter until the fixture yields zero `unknown` results.
3. **If detection broke but parsing didn't**, the TUI copy changed. Prompt markers, gate regexes, and footer strings are provider UI text and are inherently fragile — see the *Known limits* section of the ADR. Update the constants and add a fixture for that version.

Capture the new version's fixture rather than loosening the parser to accept both shapes. A fixture per version keeps the compatibility claim honest; a permissive parser quietly hides the drift.

---

## What this framework does not do

Detection still depends on provider prose — marker strings, gate regexes, and footer text. C2 makes that matching explicit, versioned, and testable; it does not make it robust. A provider that reworders its TUI still breaks detection. The difference is that the fixture for that version fails in CI and `/api/providers` reports a warning, rather than the failure surfacing to users as a mysteriously stuck session.

Bulk history indexing belongs to `@threadbase-sh/scanner` and is outside this framework, so these fixtures do not cover it.
