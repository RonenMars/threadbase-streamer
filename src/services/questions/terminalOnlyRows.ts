import type { AskOption } from "../../types";

// Claude Code's AskUserQuestion menu always appends two rows of its own after
// the model's options: a free-text field and an escape hatch. They are terminal
// affordances, not choices the model offered, so a screen-scraped card carries
// them in `options` while a structured (JSONL) card does not. Claude Code 2.1.345
// calls the field "Type something else" and has no escape hatch.
const TYPE_ROW_RE = /^type something(?: else)?\.?$/i;
const CHAT_ROW_RE = /^chat about this$/i;

/** The free-text field row, as opposed to "Chat about this". */
export const isTypeRow = (label: string): boolean => TYPE_ROW_RE.test(label.trim());

/** The "Chat about this" row. */
export const isChatRow = (label: string): boolean => CHAT_ROW_RE.test(label.trim());

export const isTerminalOnlyRow = (label: string): boolean => isTypeRow(label) || isChatRow(label);

/** How many options the model actually offered. */
export const countRealOptions = (options: AskOption[]): number =>
  options.filter((o) => !isTerminalOnlyRow(o.label)).length;

/** Which terminal-only row a label is, or undefined for one of the model's options. */
export const terminalRowKind = (label: string): AskOption["terminalRow"] =>
  isTypeRow(label) ? "other" : isChatRow(label) ? "chat" : undefined;
