import type { PermissionOption } from "../../types";
import type { CodexGateType } from "./codexGateAnswers";
import { joinWrappedQuestion } from "./detectQuestionFromScreen";

/**
 * Codex's rendered-screen regexes and predicates: readiness, busy/boot state,
 * blocking prompts (trust gate, hooks review, usage limits) and the cards built
 * from them. Pure functions of the rendered lines — no PTY, no session state.
 *
 * Lives here rather than in codex-pty-runner.ts for symmetry with the Claude
 * side, whose equivalents are already in this directory (detectPermissionGate,
 * detectQuestionFromScreen, detectShellPrompt, parseStatusLine).
 */

// Phase 0 findings (live PTY probe, not spec): Codex's status bar renders
// "Ready" (case-sensitive) once the session is actually usable, e.g.
// "gpt-5.5 medium · /path · gpt-5.5 · medium · Ready · Wo…". Two other
// observed states — "Starting" (MCP servers loading; the compose box `›`
// prefix is ALREADY visible here, so `›` alone is not a valid readiness
// signal) and "Working" (mid-turn) — must NOT be treated as ready.
export const CODEX_PROMPT_READY_TEXT = "Ready";

// Status-bar words that mean the composer is not accepting submits. `\b`
// matches at a `/`, so these alone do NOT stop a cwd like `.../Working/repo`
// from false-hitting — test them against codexStatusBarWords(), not the raw bar.
export const CODEX_BUSY_STATUS_RE = /\b(?:Starting|Working)\b/;

// The busy half that actually means "a turn is in flight". "Starting" is MCP
// boot, not a turn, so the two must not be conflated wherever the distinction
// matters (agent phase); for composer gating they are the same and
// CODEX_BUSY_STATUS_RE covers both.
export const CODEX_WORKING_STATUS_RE = /\bWorking\b/;

// Boot progress lines that appear *above* the status bar while MCP servers
// are still loading. The status bar may already omit "Starting" (or truncate
// "Ready") during this window — treating quiet as ready here is what stranded
// keystrokes in the compose box as newlines (session 61928fac).
//
// Do NOT match post-boot warnings ("MCP startup incomplete", "not logged in",
// "timed out after"): those stay on screen after Codex is usable. Matching
// them blocked Ready forever (session fbb5eb36) and left mobile stuck in
// `running` with a spinning send affordance.
export const CODEX_MCP_BOOT_RE = /Booting MCP|Starting MCP servers/i;

// Codex 0.168.0 paints its header over a bare `loading` line until the thread
// is configured, and shows the compose box (and no status bar) the whole time.
// Keys typed then are echoed by the PTY and the Enter is not taken as submit.
// Only the line right under the header counts, so a reply containing the word
// "loading" cannot match.
const CODEX_HEADER_RE = /^\s*>_ OpenAI Codex \(v[^)]*\)\s*$/;

function codexHeaderLoading(lines: string[]): boolean {
  const i = lines.findIndex((l) => CODEX_HEADER_RE.test(l));
  if (i < 0) return false;
  const next = lines.slice(i + 1).find((l) => l.trim() !== "");
  return next?.trim() === "loading";
}

// Phase 0: a brand-new `--cd <dir>` shows a blocking directory-trust gate on
// first-ever launch — a rendered screen containing this text, with options
// "1. Yes, continue" / "2. No, quit" and a "Press enter to continue" footer.
// Does not appear on `codex resume` or on later launches in an
// already-trusted directory (Codex persists trust in ~/.codex/config.toml).
export const CODEX_TRUST_GATE_REGEX = /trust the contents/i;

// Codex's hooks-review gate: shown pre-boot (fresh start AND resume) whenever
// a configured hook is new/changed vs the trusted hashes in
// ~/.codex/config.toml [hooks.state]. Options "1. Review hooks" (highlighted
// default) / "2. Trust all and continue" / "3. Continue without trusting",
// with a "Press enter to confirm or esc to go back" footer. Live-probe
// verified: a digit keypress selects AND confirms instantly (no Enter).
export const CODEX_HOOKS_GATE_REGEX = /hooks need review/i;

// Codex's single-writer lock: `codex resume` (or `codex fork`) refuses to
// attach to a rollout another process already holds open, printing
// "already has an active writer (code -32600)" and going no further. Codex
// itself is the authority here — no pre-flight can be, because the owner may
// be a TUI, VS Code, or the desktop app, and it can attach between our probe
// and our spawn.
//
// Both spellings are accepted: the message is rendered into a 120-col TUI and
// can wrap or truncate, so the JSON-RPC code is the more durable half. Matching
// runs against the RENDERED screen, so a message split across PTY chunks (or
// reordered by absolute-cursor repaints) still matches.
export const CODEX_ACTIVE_WRITER_RE = /already has an active writer|-32600/;

/** `failureCode` set on a session killed by the writer-lock detection above. */
export const CODEX_ACTIVE_WRITER_CODE = "codex_active_writer";

// Hard usage-limit error Codex prints when the account quota is exhausted.
// Codex prints the apostrophe as U+2019 in the TUI, so accept both.
export const CODEX_USAGE_LIMIT_RE = /you(?:['’]ve| have) hit your usage limit/i;

// Soft tip Codex paints when a reset is available — often the only quota
// signal on screen when a turn never starts (hard-limit text never appears).
export const CODEX_USAGE_RESET_TIP_RE = /usage limit reset available/i;

// Interactive model-switch menu shown when a turn would exceed rate limits.
export const CODEX_RATE_LIMIT_MENU_RE = /approaching rate limits/i;

export interface CodexBlockingPrompt {
  prompt: string;
  detail?: string;
  options: PermissionOption[];
  /** Tip-only (not a hard limit / rate-limit menu). Surfaced after a failed turn. */
  soft?: boolean;
}

// Codex command approvals are rendered as an EXEC card. Unlike the startup
// gates above, selecting approval is a literal `y` and rejecting is Escape;
// the numbered rows are presentation only. Require all of the card's stable
// chrome so a command or approval word left in transcript scrollback cannot
// become a permission card.
const CODEX_COMMAND_APPROVAL_HEADING_RE = /^\s*E\s*X\s*E\s*C\s*$/i;
const CODEX_COMMAND_APPROVAL_ENV_RE = /^\s*Environment:\s*.+/i;
const CODEX_COMMAND_APPROVAL_REASON_RE = /^\s*Reason:\s*.+/i;
const CODEX_COMMAND_APPROVAL_CONFIRM_RE =
  /(?:enter|return) to (?:confirm|approve)|press (?:enter|return) to (?:confirm|approve)/i;
const CODEX_COMMAND_APPROVAL_YES_RE = /^\s*›?\s*\d+\.\s*yes\b/i;
const CODEX_COMMAND_APPROVAL_NO_RE = /^\s*›?\s*\d+\.\s*no\b/i;

/**
 * Detect Codex's rendered command-approval card. This deliberately does not
 * reuse parseCodexNumberedOptions: the visible 1/2 rows do not answer this
 * dialog, while `y` and Escape do.
 */
export function detectCodexCommandApproval(lines: string[]): CodexBlockingPrompt | null {
  // The newest dialog is the last EXEC heading in the rendered buffer; an
  // earlier one may be stale transcript content above a repaint.
  let heading = -1;
  for (let i = 0; i < lines.length; i++) {
    if (CODEX_COMMAND_APPROVAL_HEADING_RE.test(lines[i])) heading = i;
  }
  if (heading < 0) return null;
  if (
    lines.some((line) => CODEX_USAGE_LIMIT_RE.test(line) || CODEX_RATE_LIMIT_MENU_RE.test(line))
  ) {
    return null;
  }

  const card = lines.slice(heading);
  if (
    !card.some((line) => CODEX_COMMAND_APPROVAL_ENV_RE.test(line)) ||
    !card.some((line) => CODEX_COMMAND_APPROVAL_REASON_RE.test(line)) ||
    !card.some((line) => CODEX_COMMAND_APPROVAL_YES_RE.test(line)) ||
    !card.some((line) => CODEX_COMMAND_APPROVAL_NO_RE.test(line)) ||
    !card.some((line) => CODEX_COMMAND_APPROVAL_CONFIRM_RE.test(line))
  ) {
    return null;
  }

  const detail = card
    .filter((line) => {
      const trimmed = line.trim();
      return (
        trimmed.length > 0 &&
        !CODEX_COMMAND_APPROVAL_HEADING_RE.test(line) &&
        !CODEX_COMMAND_APPROVAL_YES_RE.test(line) &&
        !CODEX_COMMAND_APPROVAL_NO_RE.test(line) &&
        !CODEX_COMMAND_APPROVAL_CONFIRM_RE.test(line)
      );
    })
    .join("\n");

  return {
    prompt: "Codex requests command approval",
    ...(detail ? { detail } : {}),
    options: [
      { index: 1, label: "Yes", answerKeys: "y" },
      { index: 2, label: "No", answerKeys: "\x1b" },
    ],
  };
}

// A Codex picker row: an optional selection cursor (Codex paints ">", the
// compose prefix is "›"), the number, and the label. The gutter before the
// number is captured so a description row can be told from a footer by indent.
const CODEX_PICKER_ROW_RE = /^(\s*([>›❯])?\s*)(\d+)\.\s+(.+?)\s*$/;
// Codex's compose prefix. A picker owns the screen instead of the composer, so
// a compose line below a numbered block means the block is transcript output.
const CODEX_COMPOSE_LINE_RE = /^\s*›/;
// Lines between two option rows: Codex prints one indented description line
// and one blank. More than that is prose, not a menu.
const MAX_PICKER_ROW_GAP = 2;

/**
 * Claim Codex's own numbered picker — the sign-in screen shown before login
 * ("1. Sign in with ChatGPT / 2. Sign in with Device Code / 3. Provide your own
 * API key"), and any menu of that shape (#868). Codex's other dialogs have
 * their own detectors and are checked before this one.
 *
 * Rows may be separated by one indented description line each, which is what
 * defeats the Claude-side readers: scrapePermissionGate stops at the first
 * non-option line, and detectShellPrompt's bare-confirmation branch turns the
 * trailing "Press enter to continue" into a single Continue option whose Enter
 * silently picks the highlighted row — signing the user in on one tap.
 *
 * Answer keys are the bare digit: verified live on codex-cli 0.154.0, a digit
 * selects AND confirms, the same as Codex's trust and hooks gates.
 */
export function detectCodexPicker(lines: string[]): CodexBlockingPrompt | null {
  const screenText = lines.join("\n");
  if (CODEX_TRUST_GATE_REGEX.test(screenText) || CODEX_HOOKS_GATE_REGEX.test(screenText)) {
    return null;
  }
  if (codexScreenShowsReady(lines)) return null;

  const rows: { line: number; index: number; label: string; cursor: boolean; indent: number }[] =
    [];
  for (let i = 0; i < lines.length; i++) {
    const m = CODEX_PICKER_ROW_RE.exec(lines[i]);
    if (m) {
      rows.push({
        line: i,
        index: Number(m[3]),
        label: m[4],
        cursor: Boolean(m[2]),
        indent: m[1].length,
      });
    }
  }
  if (rows.length < 2) return null;

  // The LAST contiguous 1..N run: an earlier menu may sit in the scrollback.
  let start = rows.length - 1;
  while (start > 0 && rows[start - 1].index === rows[start].index - 1) start--;
  const block = rows.slice(start);
  if (block.length < 2 || block[0].index !== 1) return null;
  if (block.filter((r) => r.cursor).length !== 1) return null;
  for (let i = 1; i < block.length; i++) {
    // Codex separates its rows with a description line AND a blank line, so a
    // blank inside the block is normal — rejecting it is what made the first
    // version of this detector inert against the real screen (#868).
    if (block[i].line - block[i - 1].line - 1 > MAX_PICKER_ROW_GAP) return null;
  }
  // A compose line below the block means this is transcript output, not a live
  // picker; the composer and a picker never share the screen.
  for (let i = block[block.length - 1].line + 1; i < lines.length; i++) {
    if (CODEX_COMPOSE_LINE_RE.test(lines[i])) return null;
  }

  // The intro sits above the block, separated from it by the same blank rows
  // Codex puts between the options — skip those before collecting it, or the
  // card carries a placeholder instead of Codex's own words. The sentence wraps
  // across rows, so the row nearest the options is only its tail (#1042).
  let above = block[0].line - 1;
  while (above >= 0 && lines[above].trim() === "") above--;
  const prompt =
    above >= 0
      ? joinWrappedQuestion(lines, above, lines[above].trim())
      : "Codex is asking you to choose";
  return {
    prompt,
    options: block.map((r) => {
      // The description is what Codex prints under the row, indented past the
      // row's number to sit under its label. A footer painted straight below
      // the last row starts at the number's own column and is not one.
      const description: string[] = [];
      for (let i = r.line + 1; i < lines.length; i++) {
        const indent = lines[i].length - lines[i].trimStart().length;
        if (lines[i].trim() === "" || indent <= r.indent || CODEX_PICKER_ROW_RE.test(lines[i])) {
          break;
        }
        description.push(lines[i].trim());
      }
      return {
        index: r.index,
        label: r.label,
        answerKeys: `${r.index}`,
        ...(description.length > 0 ? { description: description.join(" ") } : {}),
      };
    }),
  };
}

/** Parse Codex's numbered TUI menus (`1. …`, `› 2. …`). */
export function parseCodexNumberedOptions(lines: string[]): PermissionOption[] {
  const options: PermissionOption[] = [];
  for (const line of lines) {
    const m = /^\s*[>›❯]?\s*(\d+)\.\s+(.+?)\s*$/.exec(line.trimEnd());
    if (!m) continue;
    const label = m[2].replace(/\s*\(selected\)\s*$/i, "").trim();
    options.push({ index: Number(m[1]), label, answerKeys: `${m[1]}\r` });
  }
  return options;
}

/**
 * The error row at `start` plus the rows Codex wrapped it onto (up to a blank row,
 * the composer, or the rate-limit menu), joined into one sentence without the
 * leading `■`/`⚠` glyph. Undefined when `start` is -1.
 */
function joinWrappedRows(lines: string[], start: number): string | undefined {
  if (start < 0) return undefined;
  const rows = [lines[start]];
  for (let i = start + 1; i < lines.length; i++) {
    const row = lines[i];
    if (row.trim() === "" || /^\s*[›>❯]/.test(row) || CODEX_RATE_LIMIT_MENU_RE.test(row)) break;
    rows.push(row);
  }
  return rows
    .map((r) => r.trim())
    .join(" ")
    .replace(/^[■⚠]\s*/, "");
}

/**
 * Usage-limit errors, the soft "reset available" tip, and the "Approaching
 * rate limits" model-picker menu. Surfaced over the permission transport so
 * mobile shows a card instead of spinning forever in `running`.
 */
export function detectCodexBlockingPrompt(lines: string[]): CodexBlockingPrompt | null {
  const screenText = lines.join("\n");
  const usageLine = joinWrappedRows(
    lines,
    lines.findIndex((l) => CODEX_USAGE_LIMIT_RE.test(l)),
  );
  const tipLine = lines.find((l) => CODEX_USAGE_RESET_TIP_RE.test(l))?.trim();
  const rateMenu = CODEX_RATE_LIMIT_MENU_RE.test(screenText);
  if (!usageLine && !rateMenu && !tipLine) return null;

  const soft = !usageLine && !rateMenu && Boolean(tipLine);
  const prompt =
    usageLine ??
    lines.find((l) => CODEX_RATE_LIMIT_MENU_RE.test(l))?.trim() ??
    tipLine ??
    "Codex usage limit reached";
  // The reset time is usually the tail of the wrapped usage sentence, already in `prompt`.
  const resetLine = lines.find((l) => /try again at/i.test(l))?.trim();
  const detail = resetLine && !prompt.includes(resetLine) ? resetLine : undefined;
  const options = parseCodexNumberedOptions(lines);
  if (options.length === 0) {
    options.push({ index: 1, label: soft ? "Dismiss" : "OK", answerKeys: "\x1b" });
  }
  return { prompt, ...(detail ? { detail } : {}), options, ...(soft ? { soft: true } : {}) };
}

/** Last non-blank rendered line — Codex paints the status bar there. */
export function codexStatusBarLine(lines: string[]): string {
  return [...lines].reverse().find((l) => l.trim() !== "") ?? "";
}

/**
 * The status bar with its path-shaped `·` fields (containing `/` or `\`, or
 * starting with `~`) dropped, for every status-word test. The bar carries
 * the cwd at no fixed position — the field count varies — so filtering by shape
 * is the only position-independent way to keep a project path out of the match.
 */
export function codexStatusBarWords(lines: string[]): string {
  return codexStatusBarLine(lines)
    .split("·")
    .filter((f) => !/[/\\]/.test(f) && !f.trim().startsWith("~"))
    .join("·");
}

/**
 * True while the screen shows something that precedes a turn rather than being
 * one: a blocking gate dialog, MCP boot progress, or the header's `loading`.
 * All keep the composer shut, but none is the agent doing work — the status-bar half of
 * codexScreenBlocksComposer cannot tell them apart on its own, and reading
 * only that half is how the agent phase reported "working" during boot.
 */
export function codexScreenPreTurn(lines: string[]): boolean {
  const screenText = lines.join("\n");
  if (CODEX_HOOKS_GATE_REGEX.test(screenText) || CODEX_TRUST_GATE_REGEX.test(screenText)) {
    return true;
  }
  return CODEX_MCP_BOOT_RE.test(screenText) || codexHeaderLoading(lines);
}

/**
 * True while Codex must not receive composer keystrokes: gate dialogs, MCP
 * boot progress, or a Starting/Working status bar. Shared by boot detection,
 * the flat fallback, and mid-session idle re-detect.
 */
export function codexScreenBlocksComposer(lines: string[]): boolean {
  if (codexScreenPreTurn(lines)) return true;
  return CODEX_BUSY_STATUS_RE.test(codexStatusBarWords(lines));
}

/** Authoritative Ready: status-bar word present and screen not otherwise busy. */
export function codexScreenShowsReady(lines: string[]): boolean {
  if (codexScreenBlocksComposer(lines)) return false;
  return codexStatusBarWords(lines).includes(CODEX_PROMPT_READY_TEXT);
}

/**
 * Soft idle for a truncated Ready bar: compose `›` / `>` is up and nothing
 * busy is on screen. Not used as a sole boot-ready signal on quiet — `›`
 * appears during Starting — but the flat fallback requires it (or Ready)
 * before settling so a model-only status line is not mistaken for usable.
 */
export function codexScreenLooksIdle(lines: string[]): boolean {
  if (codexScreenBlocksComposer(lines)) return false;
  if (codexScreenShowsReady(lines)) return true;
  // Compose prefix: `›` (Codex default) or `>` (some Windows/ConPTY paints).
  // Require start-of-line so URLs like `https://…` do not false-hit.
  return lines.some((l) => /^\s*[›>]\s/.test(l) || l.includes("›"));
}

/**
 * True when the live compose box still holds `text`: Codex took the submit
 * `\r` as a newline, so the prompt is sitting there unsent. The compose box is
 * the last `›` line on screen; earlier `›` lines are the history echo of past
 * prompts, and a submitted prompt leaves the placeholder behind. Matched on a
 * line's opening, since a long prompt wraps. Usually that is the first line; a
 * prompt taller than the screen scrolls the first line off and the `›` row shows
 * a line from the middle, so any line of 12+ characters counts too (a shorter
 * one is too weak a probe, except the first line, which always was one).
 */
export function codexComposeHoldsText(lines: string[], text: string): boolean {
  const probes = text
    .split("\n")
    .map((l) => l.trim().slice(0, 20))
    .filter((p, i) => (i === 0 ? p : p.length >= 12));
  const compose = [...lines].reverse().find((l) => /^\s*[›>]\s/.test(l));
  if (!compose) return false;
  const row = compose.replace(/^\s*[›>]\s/, "").trimStart();
  return probes.some((p) => row.startsWith(p));
}

// Build the question card for a gate, broadcast over the existing `permission`
// WS transport (mobile already renders these as tappable cards). Real options
// keep their literal on-screen digits; the synthetic "remember" variants
// continue the numbering and are intercepted in sendKeys() — they never reach
// the PTY as-is. answerKeys mirrors `${index}\r` so old clients (index
// fallback) and new clients (answerKeys) send identical bytes.
// "1. Review hooks" is deliberately omitted: a per-hook review screen is a
// desktop affordance with no workable mobile rendering.
export function gateCard(
  gate: CodexGateType,
  lines: string[],
): { prompt: string; options: PermissionOption[] } {
  if (gate === "hooks") {
    const countLine = lines.find((l) => /new or changed/i.test(l))?.trim();
    return {
      prompt: [
        "Hooks need review",
        countLine,
        "Hooks can run outside the sandbox after you trust them.",
      ]
        .filter(Boolean)
        .join(" — "),
      options: [
        { index: 2, label: "Trust all and continue", answerKeys: "2\r" },
        { index: 3, label: "Continue without trusting (hooks won't run)", answerKeys: "3\r" },
        {
          index: 4,
          label: "Trust all and continue (remember for all projects)",
          answerKeys: "4\r",
        },
        {
          index: 5,
          label: "Continue without trusting (remember for all projects)",
          answerKeys: "5\r",
        },
      ],
    };
  }
  return {
    prompt:
      lines.find((l) => CODEX_TRUST_GATE_REGEX.test(l))?.trim() ??
      "Do you trust the contents of this directory?",
    options: [
      { index: 1, label: "Yes, continue", answerKeys: "1\r" },
      { index: 2, label: "No, quit", answerKeys: "2\r" },
      { index: 3, label: "Yes, continue (remember for all projects)", answerKeys: "3\r" },
    ],
  };
}
