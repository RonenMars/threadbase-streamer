import {
  CLAUDE_CODE_PROVIDER,
  CODEX_CLI_PROVIDER,
  COPILOT_PROVIDER,
  CURSOR_PROVIDER,
  canonicalizeProviderName,
  GROK_BUILD_PROVIDER,
  MUSE_PROVIDER,
  type ProviderName,
} from "../../providers";

/**
 * Provider capability declarations (C2).
 * See docs/architecture/2026-07-24-provider-compatibility.md.
 *
 * Every field here is a branch that ALREADY exists somewhere in the codebase —
 * this promotes it from an implied code path to queryable data. The point is
 * that a client can ask what a provider supports instead of discovering it by
 * attempting an action and getting a 501 or a silently wrong result.
 */
export interface ProviderCapabilities {
  /**
   * How a fresh session gets its id.
   * `explicit`   — we generate it and pass it in (Claude: `--session-id <uuid>`).
   * `late-bound` — the CLI creates its own and we discover it afterwards
   *                (Codex: no `--session-id` equivalent, so the rollout id is
   *                found by watching the sessions dir after spawn).
   */
  freshSessionId: "explicit" | "late-bound";
  /** Whether the CLI can replay a prior transcript from an id. */
  resume: "native" | "unsupported";
  /**
   * How a system prompt reaches the CLI.
   * `flag`       — a dedicated flag (Claude: `--system-prompt`).
   * `positional` — passed as the opening turn (Codex has no flag).
   */
  systemPrompt: "flag" | "positional" | "unsupported";
  /** We can detect and parse structured question menus from the TUI. */
  structuredQuestions: boolean;
  /** We can detect permission/trust gates and answer them programmatically. */
  permissionGates: boolean;
  /**
   * We can send input to a live session. False means read-only observation —
   * the honest state for a provider whose input path we do not understand.
   */
  liveControl: boolean;
  /**
   * A session can be given directories beyond its working directory at spawn
   * (`additionalPaths` on start/resume). Claude and Codex both take
   * `--add-dir`; Codex verified on 0.140.0 and 0.160.1, including its
   * `resume` and `fork` subcommands.
   */
  multiDirectory: boolean;
}

/**
 * Provider versions an adapter's parsing and detection were captured against.
 *
 * `captured` lists the versions we hold fixtures for. `min`/`max` bound the
 * range we claim to support. A provider outside that range still runs — it just
 * reports a compatibility warning rather than pretending to be verified.
 */
export interface VerifiedAgainst {
  min?: string;
  max?: string;
  captured: string[];
}

/**
 * Outcome of normalizing one native-history line.
 *
 * The `ignored` / `unknown` split is the reason this type exists. Today every
 * non-chat line returns null (src/utils/codexConversationLine.ts), so "a
 * session_meta header we deliberately skip" and "a shape this adapter has never
 * seen" are indistinguishable — and a provider schema change therefore renders
 * an empty conversation with no error at all.
 */
export type NormalizeResult =
  /** Recognized chat content, normalized to the client-facing shape. */
  | { kind: "message"; line: string }
  /** Recognized, but deliberately not rendered (headers, dupes, injected context). */
  | { kind: "ignored"; reason: string }
  /** NOT recognized. Counted and surfaced as a compatibility signal. */
  | { kind: "unknown"; raw: string; reason: string };

/**
 * The descriptive half of a provider integration. `SessionRunner` (types.ts) is
 * the behavioural half — how to spawn and drive the CLI. This is what the
 * integration claims about itself, so adding a provider means implementing a
 * declared surface rather than copying a runner and hoping.
 */
export interface ProviderAdapter {
  name: ProviderName;
  capabilities: ProviderCapabilities;
  verifiedAgainst: VerifiedAgainst;
  /** Installed provider version, or null when it cannot be determined. */
  detectVersion(): Promise<string | null>;
  /** Classify one raw native-history line. Never silently discards. */
  normalizeLine(line: string): NormalizeResult;
}

// ─── Declared capabilities ────────────────────────────────────────────
//
// Each value below is sourced from existing behaviour, not aspiration:
//   Claude  — `--session-id` (pty-manager.ts), `--resume`, `--system-prompt`,
//             OSC-777 gates + "Enter to select" menus (services/questions/*).
//   Codex   — no fresh-session id (codex-pty-runner.ts: "start() always means
//             resume"), `codex resume <id>`, prompt passed positionally, and
//             trust/hooks gates detected by regex. Codex has no equivalent of
//             Claude's AskUserQuestion menu that we parse, hence
//             structuredQuestions: false.

export const CLAUDE_CODE_CAPABILITIES: ProviderCapabilities = {
  freshSessionId: "explicit",
  resume: "native",
  systemPrompt: "flag",
  structuredQuestions: true,
  permissionGates: true,
  liveControl: true,
  multiDirectory: true,
};

export const CODEX_CLI_CAPABILITIES: ProviderCapabilities = {
  freshSessionId: "late-bound",
  resume: "native",
  systemPrompt: "positional",
  structuredQuestions: false,
  permissionGates: true,
  liveControl: true,
  multiDirectory: true,
};

// Cursor CLI (`agent`): `--resume=<chatId>` and a positional opening prompt are
// documented. Fresh chats mint their own id (no `--session-id`). We do not yet
// scrape its TUI for questions or permission cards, so those stay false.
export const CURSOR_CLI_CAPABILITIES: ProviderCapabilities = {
  freshSessionId: "late-bound",
  resume: "native",
  systemPrompt: "positional",
  structuredQuestions: false,
  permissionGates: false,
  liveControl: true,
  multiDirectory: false,
};

/**
 * Capabilities for a provider we do not recognize.
 *
 * This is the generic-terminal fallback: stream bytes, accept input, and claim
 * no semantic understanding. It exists because the current behaviour is worse —
 * `coerceProviderForRunner` (providers.ts) silently maps an unknown provider to
 * claude-code, so an unrecognized CLI gets driven with Claude's argv, Claude's
 * markers, and Claude's env scrubbing. Admitting we don't know beats asserting
 * the wrong thing.
 */
export const GENERIC_TERMINAL_CAPABILITIES: ProviderCapabilities = {
  freshSessionId: "late-bound",
  resume: "unsupported",
  systemPrompt: "unsupported",
  structuredQuestions: false,
  permissionGates: false,
  liveControl: true,
  multiDirectory: false,
};

// Vendor intake confirms explicit IDs and native resume. Its folder trust and
// tool permission cards are read off the screen (services/questions/
// copilotScreen.ts). An `ask_user` choice travels the same way, as a permission
// card rather than a structured question, hence structuredQuestions: false.
export const COPILOT_CAPABILITIES: ProviderCapabilities = {
  freshSessionId: "explicit",
  resume: "native",
  systemPrompt: "unsupported",
  structuredQuestions: false,
  permissionGates: true,
  liveControl: true,
  // The runner passes no extra directories, and no `--add-dir` equivalent is
  // verified for this CLI yet.
  multiDirectory: false,
};

// Grok Build TUI (`grok` 2.0.25 help): `--session-id`, `--resume`, `--fork`,
// `--system-prompt`, `--add-dir`. The TUI itself is uncaptured, so gates and
// structured questions stay false. Do not treat this as Cursor.
export const GROK_BUILD_CAPABILITIES: ProviderCapabilities = {
  freshSessionId: "explicit",
  resume: "native",
  systemPrompt: "flag",
  structuredQuestions: false,
  permissionGates: false,
  liveControl: true,
  multiDirectory: true,
};

// `muse serve` (JSON-RPC, muse 1.5.5). Approvals and single-choice questions both
// travel as permission cards. The protocol has no system-prompt field.
export const MUSE_CAPABILITIES: ProviderCapabilities = {
  freshSessionId: "explicit",
  resume: "native",
  systemPrompt: "unsupported",
  structuredQuestions: false,
  permissionGates: true,
  liveControl: true,
  multiDirectory: true,
};

// The app-server runner (flag codexAppServer) has no screen to scrape and does not
// implement approvals or --add-dir yet, so it must not claim them.
const CODEX_APP_SERVER_CAPABILITIES: ProviderCapabilities = {
  ...CODEX_CLI_CAPABILITIES,
  permissionGates: false,
  multiDirectory: false,
};

export function capabilitiesFor(
  provider: ProviderName,
  flags: { codexAppServer?: boolean } = {},
): ProviderCapabilities {
  switch (canonicalizeProviderName(provider) ?? provider) {
    case CLAUDE_CODE_PROVIDER:
      return CLAUDE_CODE_CAPABILITIES;
    case CODEX_CLI_PROVIDER:
      return flags.codexAppServer ? CODEX_APP_SERVER_CAPABILITIES : CODEX_CLI_CAPABILITIES;
    case COPILOT_PROVIDER:
      return COPILOT_CAPABILITIES;
    case CURSOR_PROVIDER:
      return CURSOR_CLI_CAPABILITIES;
    case GROK_BUILD_PROVIDER:
      return GROK_BUILD_CAPABILITIES;
    case MUSE_PROVIDER:
      return MUSE_CAPABILITIES;
    default:
      return GENERIC_TERMINAL_CAPABILITIES;
  }
}
