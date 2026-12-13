// The footer under an AskUserQuestion menu, which is what tells it apart from a
// permission gate. Shared, because a detector that misses a wording does not just
// lose the question: the gate and picker detectors then claim the menu instead.
//
// Up to 2.1.341 every row says "enter to select". Claude Code 2.1.345 names the
// focused row's own key: "enter to submit" on the free-text row, "space to toggle"
// and "enter to confirm" in a multi-select, always behind "↑/↓ to navigate". The
// navigate segment is required because other dialogs say "enter to confirm" too.
// ponytail: a future numbered picker with that exact pair would read as a question
// menu; tell it apart by its header if one shows up.
//
// A terminal of about 50 columns drops the navigate segment, so there the two rows
// with wording of their own are matched by it. The Next row reads just "enter to
// confirm · esc to cancel", the same as those other dialogs, and stays unmatched.
const PER_ROW_KEY =
  "^\\s*↑/↓ to navigate\\s*·(?:[^·]*·)*\\s*(?:enter to (?:submit|confirm)|space to toggle)\\s*·" +
  "|(?:^|·)\\s*(?:space to toggle\\s*·\\s*esc to cancel|enter to (?:submit|confirm)\\s*·\\s*ctrl\\+g to edit)";

/** The footer anywhere in the line. Loose: also true for prose that quotes "Enter to select". */
export const ASK_FOOTER_RE = new RegExp(`Enter to select|${PER_ROW_KEY}`, "i");

/**
 * The footer as a whole `·`-separated segment of its row, not just its start:
 * 2.1.341 paints "↑/↓ to navigate · enter to select · esc to cancel".
 */
export const ASK_FOOTER_ROW_RE = new RegExp(
  `(?:^|·)\\s*Enter to select\\s*(?:·|$)|${PER_ROW_KEY}`,
  "i",
);
