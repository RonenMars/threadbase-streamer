---
title: MCP Self-Handoff to the Streamer - Plan
type: feat
date: 2026-11-22
artifact_contract: ce-unified-plan/v1
product_contract_source: ce-plan-bootstrap
execution: code
---

# MCP Self-Handoff to the Streamer - Plan

## Goal Capsule

- **Objective:** A user working in an ordinary terminal Claude Code session can type one slash command and keep the same conversation going as a Threadbase-managed session, reachable from the phone, without leaving the session to find its id or running adopt from another client.
- **Means:** a new `handoff_to_threadbase` MCP tool plus an MCP prompt, backed by a deferred variant of the existing adopt flow that fires after the calling turn ends (KTD1, KTD2).
- **Authority:** this plan's R-IDs win on product behavior; KTDs win on mechanism; `CLAUDE.md` repo rules (public repo, no real identifiers, conventional commits) override both.
- **Stop conditions:** stop and ask if the Claude registry `status` field turns out not to flip to `idle` after a turn on the installed Claude Code, or if it reads `idle` while a turn is paused on a permission prompt or a question card (KTD3 rests on both), or if adopt cannot be split into a reusable core without changing its HTTP contract.
- **Execution profile:** Standard, 4 units, one PR on a `feat/` branch; U1 lands first, U2–U4 depend on it.
- **Finishes and ships:** the implementer opens the PR; merging needs the user's separate approval.

---

## Product Contract

### Summary

Add an MCP tool, `handoff_to_threadbase`, that a Claude Code session calls on itself.
The tool identifies its own conversation from Claude's process registry and asks the streamer to adopt it once the current turn has finished.
The streamer answers at once with "scheduled", waits for the turn to end, then runs the existing adopt flow: SIGTERM the terminal process and respawn the conversation under a managed PTY with `--resume`.
An MCP prompt exposes the same action as `/mcp__threadbase__handoff_to_threadbase`.

### Problem Frame

Adopt (`POST /api/sessions/:id/adopt`) already moves an external session under the streamer, but only another client can call it, because it kills the owning process inside the request.
Called from inside the session, that kill would land mid-tool-call: the MCP shim is a stdio child of the same Claude process, so it dies before replying and the conversation is left with a dangling `tool_use` and no final answer.
The session also cannot name itself today; a user has to look the id up in `list_sessions` first.

### Requirements

**Invocation**

- R1. A Claude Code session can request its own handoff through one MCP tool call with no arguments.
- R2. The same action is available as an MCP prompt, so it appears as a slash command in Claude Code.
- R3. The tool resolves the calling session's conversation id itself, from Claude's process registry (`~/.claude/sessions/<pid>.json`), never from an argument the agent supplies.

**Timing and outcome**

- R4. The tool returns within a few seconds with a "scheduled" result; the terminal process is not signalled before the calling turn has ended.
- R5. After the turn ends, the conversation continues as a managed session with the same conversation id, appearing in `list_sessions` and on mobile as managed.
- R6. A deferred handoff that cannot complete (turn never ends within the ceiling, adopt refused, streamer restarted) leaves the terminal session running and is logged with a reason.

**Refusals**

- R7. The tool refuses, with a message the agent can relay, when the caller is not a Claude Code session, when the session is already managed by this streamer, or when the installed Claude Code's registry carries no turn status.
- R8. Against a streamer that predates this feature, the tool fails without killing the terminal session.

### Key Decisions

- **Claude Code only.** Codex, Cursor and Copilot have no equivalent self-identifying registry with a turn status. Governs R3, R7. (session-settled: user-approved — chosen over multi-provider: only Claude's registry gives both pid→session and turn state)
- **Approval is Claude Code's own tool-permission prompt; no phone approval.** Governs R1. (session-settled: user-approved — chosen over a mobile confirm card: the user is at the terminal when they ask)
- **No extra guard for auto or bypass mode.** In those modes Claude Code shows no permission prompt, so the model can request a handoff unprompted; the session never ends itself, the streamer's takeover ends it as a third party, after the turn. Governs R1. (session-settled: user-approved — chosen over a one-time token only the slash command hands out: the takeover is the streamer's act, not the session's)
- **Tool answers immediately; the streamer finishes after the turn.** Governs R4, R5. (session-settled: user-approved — chosen over a blocking tool: a blocking call is killed by its own adopt)

### Acceptance Examples

- AE1. Covers R4, R5. **Given** a terminal Claude session idle at its prompt, **when** the user runs `/mcp__threadbase__handoff_to_threadbase` and approves the tool, **then** the agent replies "handing off", the turn ends, the terminal Claude exits within a few seconds, and `list_sessions` shows the same conversation id as `managed`.
- AE2. Covers R6. **Given** a scheduled handoff, **when** the user types a new prompt before the turn settles and that turn runs past the ceiling, **then** no kill happens and the streamer logs `session.adopt_deferred_dropped` with `reason: "turn_ceiling"`.
- AE3. Covers R7. **Given** a session the streamer spawned, **when** it calls the tool, **then** the tool returns "already managed by Threadbase" and nothing is scheduled.
- AE4. Covers R8. **Given** a streamer without the new route, **when** the tool calls it, **then** it receives 404, reports "streamer too old for handoff", and the terminal session keeps running.

### Scope Boundaries

Non-goals, considered and not built:

- Cancelling a scheduled handoff. A pending job dies with the ceiling or the terminal session; add a cancel route only if users report scheduling one by mistake.
- Persisting pending jobs across a streamer restart. A restart drops the job and the terminal session keeps running, which is the safe outcome (R6); persist only if restarts during the wait window turn out to be common.
- A transcript (`turn_duration`) or JSONL-quiet fallback for turn end. A Claude Code without registry `status` is refused up front (R7) rather than guessed at; revisit if a supported Claude Code version lacks the field.

### Deferred to Follow-Up Work

- Mobile: a toast or banner when a session arrives through self-handoff (tb-mobile, file separately).
- Multi-provider self-handoff once Codex/Cursor expose a pid→session registry with turn state.

---

## Planning Contract

### Key Technical Decisions

- KTD1. **A new route, `POST /api/sessions/:id/adopt-after-turn`, not a body flag on `/adopt`.** An older streamer ignores an unknown body and would adopt at once, killing the caller mid-tool-call; an unknown path answers 404 instead (R8). Returns 202 `{ scheduled: true, sessionId, ceilingMs }`; a repeat call for a session already pending returns the same 202 (idempotent).
- KTD2. **Split `handleAdopt` into an adopt core and an HTTP wrapper.** The core (`resolveExternalOwner` → `terminateExternalOwner` → spawn → store/watch/broadcast) returns a result object; `handleAdopt` maps it to the existing status codes unchanged, and the deferred job calls the core directly. No behavior change to `/adopt`.
- KTD3. **Turn end = the registry entry's `status` reads `idle` with `statusUpdatedAt` later than the request, held for 2 s.** The fields are already parsed (`parseClaudeRegistryEntry` in `src/services/sessions/processSessionIds.ts`) and surfaced as `turnState` by `src/process-discovery.ts`. The 2 s hold mirrors `TURN_DONE_SETTLE_MS` and lets the final assistant line reach the JSONL before `--resume` reads it; going `busy` again restarts the wait.
- KTD4. **Ceiling: 10 minutes from the request, code constant.** Past it the job is dropped (R6). Long enough for a reply after a slow tool approval, short enough that a forgotten request does not kill a session hours later.
- KTD5. **Self-identification walks the shim's ancestor pids.** Starting at `process.ppid`, read `~/.claude/sessions/<pid>.json` through the existing registry reader, up to a few levels, and take the first valid entry. Verified on this machine: the shim's parent is the `claude` process with a registry entry; the walk covers a wrapper process in between. The streamer re-validates the pid→session pair against its own registry read before scheduling, so the request cannot target another conversation.
- KTD6. **The tool is not read-only.** It registers without `readOnlyHint` and with `destructiveHint: true`, so Claude Code asks for permission (the approval in Key Decisions).

### High-Level Technical Design

```mermaid
sequenceDiagram
  participant U as User (terminal)
  participant C as Claude Code
  participant S as MCP shim (stdio child)
  participant T as Streamer
  U->>C: /mcp__threadbase__handoff_to_threadbase
  C->>S: tools/call handoff_to_threadbase (after permission prompt)
  S->>S: walk ancestors, read ~/.claude/sessions/<pid>.json
  S->>T: POST /api/sessions/:id/adopt-after-turn {pid}
  T->>T: validate pid/session, not managed, status present
  T-->>S: 202 scheduled
  S-->>C: "Handing off; this terminal will close"
  C->>U: final reply, turn ends
  loop every 500 ms until idle+2s or ceiling
    T->>T: re-read registry entry for pid
  end
  T->>C: SIGTERM (adopt core)
  T->>T: spawn claude --resume <id> under PTY, broadcast session_list
```

Deferred job states: `pending` → `firing` → `adopted` | `dropped(reason)`, where reason is `turn_ceiling`, `owner_gone`, or the adopt core's refusal code.

### Assumptions

- The registry `status` flips to `idle` after every turn on the Claude Code versions in use (checked live here: `busy` during this turn). If it does not, the stop condition in the Goal Capsule applies.
- Unverified: the registry `status` stays `busy` while a turn waits on a permission prompt or an `AskUserQuestion` card. Check it live before writing KTD3's waiter; if it reads `idle` there, the job would fire mid-turn, so stop and ask.
- Adopt respawns with the streamer's own `claudeFlags` and the primary directory only, so a terminal session started with its own `--model`, permission mode or `--add-dir` continues without them. That matches `/adopt` today; U4 documents it.

### Risks

- Registry format is internal and undocumented; `parseClaudeRegistryEntry` already reads it defensively, and R7's refusal covers a missing `status`.
- PR #1317 (`feat/mcp-read-tools`) also edits `cli/mcp/index.ts` and the tool-list assertion in `__tests__/e2e/mcp-e2e.test.ts`; whichever merges second rebases and extends the list.

---

## Implementation Units

### U1. Deferred adopt in the streamer

- **Goal:** `POST /api/sessions/:id/adopt-after-turn` schedules an adopt that fires after the session's turn ends.
- **Requirements:** R4, R5, R6, R7 (managed / no-status refusals), R8; KTD1–KTD4.
- **Dependencies:** none.
- **Files:**
  - `src/api/handlers/sessions.handlers.ts` (adopt core split, new handler, pending-job map)
  - `src/api/routes/sessions.routes.ts` (new route, passes `incoming` for the body)
  - `src/api/types/api-deps.ts` and `src/server-wiring.ts` (new handler on `ApiDeps`)
  - `__tests__/adopt-after-turn.test.ts` (new); existing `__tests__/adopt-*.test.ts` stay green
- **Approach:**
  1. Extract the adopt core per KTD2; keep `handleAdopt`'s responses byte-identical.
  2. Handler validates the body `{ pid }`, re-reads that pid's registry entry, and checks it names `:id` (else `HANDOFF_SESSION_MISMATCH`), carries `status` (else `HANDOFF_NO_TURN_STATE`), and is not owned by `SessionStore.ownsConversation` (else `HANDOFF_ALREADY_MANAGED`).
     It then calls `resolveExternalOwner(sessionId, "adopt")` as a non-destructive pre-flight and returns its refusal instead of 202, so a missing discovery row or project path reaches the agent before it tells the user the terminal will close; the job re-resolves at fire time.
     Every refusal from this route is a 4xx with `{ error, code }`, including a passed-through adopt-core refusal that lacks one (`HANDOFF_NOT_DISCOVERED` for its 404), so the shim can tell a refusal from a missing route.
     The non-Claude case never reaches this route: the shim refuses it first (U2).
  3. Store a pending job keyed by session id with a poll timer per KTD3 and a ceiling per KTD4; fire the core, then delete the job.
  4. Log `session.adopt_scheduled`, `session.adopt_deferred_fired`, `session.adopt_deferred_dropped` (`reason`).
  5. Clear pending timers in server shutdown so they do not hold the process open.
- **Patterns to follow:** existing `handleAdopt` / `handleTerminate`; the `ALREADY_HANDLED` sentinel pattern in `api/routes/`; registry reads via `readClaudeSessionRegistry`.
- **Test scenarios:**
  - A registry entry flipping `busy` → `idle` after the request fires adopt once, after the 2 s hold.
  - `idle` with `statusUpdatedAt` earlier than the request does not fire.
  - `idle` → `busy` within the hold restarts the wait.
  - Never going idle drops the job at the ceiling with `reason: "turn_ceiling"`, and no kill is sent.
  - The owner pid exiting on its own before idle drops with `reason: "owner_gone"`.
  - A pid whose registry entry names a different session returns 4xx and schedules nothing.
  - A managed session returns `HANDOFF_ALREADY_MANAGED`.
  - An entry without `status` returns `HANDOFF_NO_TURN_STATE`.
  - A session whose project directory is missing returns 4xx `ADOPT_PROJECT_PATH_MISSING` at schedule time and schedules nothing.
  - A session discovery has no row for returns 404 with `code: "HANDOFF_NOT_DISCOVERED"`.
  - A second call while pending returns the same 202 and leaves one job.
  - `POST /:id/adopt` keeps its existing status codes and bodies (characterization before the split).
- **Execution note:** write the `/adopt` characterization test before extracting the core.
- **Verification:** the new route returns 202 and the job fires or drops as above; the existing adopt tests pass unchanged.

### U2. `handoff_to_threadbase` tool in the MCP shim

- **Goal:** the shim exposes a tool that identifies its own session and calls the U1 route.
- **Requirements:** R1, R3, R4, R7 (non-Claude refusal), R8; KTD5, KTD6.
- **Dependencies:** U1.
- **Files:**
  - `cli/mcp/client.ts` (add a `post` beside `get`, same key redaction and error mapping)
  - `cli/mcp/handoff.ts` (new tool + ancestor walk)
  - `cli/mcp/index.ts` (register; per-tool annotations instead of the blanket `readOnlyHint`)
  - `__tests__/mcp-handoff.test.ts` (new)
- **Approach:**
  1. Ancestor walk per KTD5, reusing the registry parser from `src/services/sessions/processSessionIds.ts`; a parent lookup via `ps -o ppid= -p <pid>` is enough on macOS/Linux, and Windows returns the non-Claude refusal.
  2. Map 202 to a short instruction for the agent: tell the user the terminal will close after this reply and the session continues in Threadbase, then end the turn.
  3. Map a 404 whose body has no `code` to "streamer too old for handoff" (R8), and every U1 refusal code, a 404 with a code included, to its own message.
- **Patterns to follow:** `cli/mcp/streamer-info.ts` tool shape, `textResult`, `StreamerHttpError`.
- **Test scenarios:**
  - A fake ancestor chain whose second hop has a registry entry resolves that session id and pid.
  - No registry entry within the walk returns the non-Claude refusal without any HTTP call.
  - 202 returns text telling the agent to finish its reply.
  - 404 with no `code` returns the too-old message; 404 with `HANDOFF_NOT_DISCOVERED` returns its own message.
  - `HANDOFF_ALREADY_MANAGED` returns the already-managed message.
  - `client.post` redacts the key from an error, as `get` does.
- **Verification:** the tool appears in `listTools` without `readOnlyHint`, and its handler maps each response as listed.

### U3. Slash-command prompt

- **Goal:** `/mcp__threadbase__handoff_to_threadbase` appears in Claude Code and triggers the tool.
- **Requirements:** R2.
- **Dependencies:** U2.
- **Files:**
  - `cli/mcp/index.ts` (register one prompt)
  - `__tests__/e2e/mcp-e2e.test.ts` (extend the tool list, assert the prompt list)
- **Approach:** a prompt with no arguments whose message asks the agent to call `handoff_to_threadbase` and then end its turn with one line to the user.
- **Test scenarios:**
  - `listPrompts` returns exactly `handoff_to_threadbase`.
  - `getPrompt` returns a message naming the tool.
  - The tool-list assertion includes `handoff_to_threadbase`.
- **Verification:** the e2e suite lists the prompt and the tool.

### U4. Docs

- **Goal:** the feature is documented where adopt and the MCP tools already are.
- **Requirements:** R1–R8 (reference only).
- **Dependencies:** U1–U3.
- **Files:**
  - `docs/agents/tooling.md` (tool and slash command; in auto or bypass permission mode the tool runs without a prompt)
  - `CLAUDE.md` ("Session ownership terms": adopt can now be self-requested, fires after the turn, and like `/adopt` does not carry the terminal session's own CLI flags or extra directories)
- **Approach:** one short paragraph each; no real hostnames or ids (public repo).
- **Test expectation:** none -- docs only.
- **Verification:** both files mention the route, the tool and the turn-end rule.

---

## Verification Contract

| Gate | Command | Applies to |
|---|---|---|
| Lint + typecheck | `npm run lint` | all units |
| Targeted tests | `npx vitest run __tests__/adopt-after-turn.test.ts __tests__/mcp-handoff.test.ts __tests__/e2e/mcp-e2e.test.ts` | U1–U3 |
| Full suite | `npm test` (redirect to a file; triage by failure signature per `CLAUDE.md`) | before the PR |
| Manual QA | Run the new build as dev (`node dist/cli.cjs serve`), open a plain terminal `claude` in a scratch project, run the slash command, confirm AE1; then schedule a handoff and have the agent call an approval-gated tool before ending its turn, and confirm no kill happens while that prompt is open | U1–U3 |

Use the Node version in `.nvmrc`. Manual QA must not use `npm run deploy` without the user's approval: a local deploy kills live sessions.

---

## Definition of Done

- AE1–AE4 hold, each backed by a test or the manual QA run.
- `/adopt` responses are unchanged (the U1 characterization test passes).
- Lint and the full suite pass, with real pass/fail counts reported.
- No dead code from abandoned approaches remains in the diff.
- No real hostname, key or session id appears in tests, fixtures or docs.
