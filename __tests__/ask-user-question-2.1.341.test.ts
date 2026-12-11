import { readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";
import { scrapePermissionGate } from "../src/services/questions/detectPermissionGate";
import {
  detectQuestionFromScreen,
  isQuestionMenuOnScreen,
  questionCursorRow,
} from "../src/services/questions/detectQuestionFromScreen";
import { renderRaw } from "./helpers/render-raw";

// Raw bytes captured from Claude Code 2.1.341 (haiku, 120x40): a single-select
// AskUserQuestion whose question wraps over three rows. This version moved
// "enter to select" into the middle of the footer ("↑/↓ to navigate · enter to
// select · esc to cancel"), so a footer test anchored at the row start missed the
// menu. The OSC 777 notify ~6s later then sent it down the permission path, which
// keeps only the row above the options: the card read "happen with pull request 42?".
const screen = () =>
  renderRaw(
    readFileSync(
      join(__dirname, "fixtures", "ask-user-question", "claude-2.1.341-wrapped-question.raw"),
      "utf8",
    ),
  );

const QUESTION =
  "Pull request 42 passes all six checks and can merge, but pull request 41 also changes the same home page screenshots, so whichever one merges second must rebase and regenerate its images before it can land. What should happen with pull request 42?";

describe("AskUserQuestion on Claude Code 2.1.341", () => {
  it("recognises the menu with the footer's new segment order", async () => {
    const lines = await screen();
    expect(isQuestionMenuOnScreen(lines)).toBe(true);
    expect(questionCursorRow(lines)).toBe(0);
  });

  it("reads the whole wrapped question, not its last row", async () => {
    const lines = await screen();
    const q = detectQuestionFromScreen(lines)?.questions[0];
    expect(q?.question).toBe(QUESTION);
    expect(q?.options.slice(0, 3).map((o) => o.label)).toEqual([
      "Merge now",
      "Hold until 41 merges",
      "Leave it",
    ]);
    // What the permission path would have shown instead: the reason the menu
    // must never reach it.
    expect(scrapePermissionGate(lines)?.prompt).toBe("happen with pull request 42?");
  });
});
