import { readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";
import {
  detectGateScreen,
  detectPickerScreen,
} from "../src/services/questions/detectPermissionGate";
import {
  detectQuestionFromScreen,
  isChatRowOnScreen,
  isQuestionMenuOnScreen,
  isUnreadableQuestionForm,
  questionCursorRow,
} from "../src/services/questions/detectQuestionFromScreen";
import { detectStartupChoiceGate } from "../src/services/questions/detectStartupChoiceGate";
import { renderRaw } from "./helpers/render-raw";

// Raw bytes captured from Claude Code 2.1.345 (haiku, 120x40). This version:
// - names the key of the focused row in the footer, so it reads "enter to select"
//   only on a single-select option ("enter to submit" on the free-text row,
//   "space to toggle" and "enter to confirm" in a multi-select);
// - renamed "Type something." to "Type something else" and dropped "Chat about this";
// - replaced the "☐ Header" chip with "Ask · Header", and the review screen's
//   "Ready to submit your answers?" with the list of answers.
const screen = (name: string, version = "2.1.345", cols = 120, rows = 40) =>
  renderRaw(
    readFileSync(
      join(__dirname, "fixtures", "ask-user-question", `claude-${version}-${name}.raw`),
      "utf8",
    ),
    cols,
    rows,
  );

describe("AskUserQuestion on Claude Code 2.1.345", () => {
  it.each([
    ["single", "enter to select", 0],
    ["single-type-row", "enter to submit", 2],
    ["single-typed", "enter to submit", 2],
    ["multi", "space to toggle", 0],
    ["multi-toggled", "space to toggle", 0],
    ["multi-type-row", "enter to confirm", 3],
    ["multi-submit-row", "enter to confirm", null],
    ["two-tab1", "enter to select", 0],
    ["two-tab2", "space to toggle", 0],
    ["two-review", "enter to select", 0],
    ["long-question", "enter to select", 0],
  ])("%s (%s) is an open question menu and nothing else", async (name, footer, cursor) => {
    const lines = await screen(name);
    expect(lines.some((l) => l.includes(footer))).toBe(true);
    expect(isQuestionMenuOnScreen(lines)).toBe(true);
    expect(questionCursorRow(lines)).toBe(cursor);
    // Any of these claiming the screen opens a second, false permission card.
    expect(detectGateScreen(lines)).toBeNull();
    expect(detectPickerScreen(lines)).toBeNull();
    expect(detectStartupChoiceGate(lines)).toBeNull();
  });

  it.each(["single", "single-type-row"])("%s marks the free-text row", async (name) => {
    const q = detectQuestionFromScreen(await screen(name))?.questions[0];
    expect(q).toMatchObject({ question: "Which color?", multiSelect: false });
    expect(q?.options.map((o) => [o.label, o.terminalRow])).toEqual([
      ["Red", undefined],
      ["Blue", undefined],
      ["Type something else", "other"],
    ]);
  });

  it.each(["multi", "multi-toggled", "multi-type-row", "multi-submit-row"])(
    "%s reads the same multi-select card, without the Submit row",
    async (name) => {
      const q = detectQuestionFromScreen(await screen(name))?.questions[0];
      expect(q).toMatchObject({ question: "Which fruits?", multiSelect: true });
      expect(q).not.toHaveProperty("multiSelectUnverified");
      expect(q?.options.at(-1)).toEqual({
        label: "Type something else",
        description: "",
        terminalRow: "other",
      });
      expect(q?.options.slice(0, -1).map((o) => o.label)).toEqual(["Apple", "Pear", "Plum"]);
    },
  );

  it("reads each tab of a two-question form", async () => {
    const tab1 = detectQuestionFromScreen(await screen("two-tab1"))?.questions[0];
    const tab2 = detectQuestionFromScreen(await screen("two-tab2"))?.questions[0];
    expect(tab1).toMatchObject({ question: "Pick a fruit?", multiSelect: false });
    expect(tab2).toMatchObject({ question: "Pick toppings?", multiSelect: true });
  });

  it("cards the review screen, which no longer asks anything", async () => {
    const lines = await screen("two-review");
    expect(lines.some((l) => l.includes("?") && /ready to submit/i.test(l))).toBe(false);
    const q = detectQuestionFromScreen(lines)?.questions[0];
    expect(q?.question).toBe("Ready to submit your answers?");
    expect(q?.options.map((o) => o.label)).toEqual(["Submit answers", "Cancel"]);
  });

  it("reads a question with paragraphs under the new header", async () => {
    const q = detectQuestionFromScreen(await screen("long-question"))?.questions[0];
    expect(q?.question).toMatch(
      /^Commit it with this message\? Body: .* Proof: the full suite ran twice on a clean checkout\.$/,
    );
  });

  it("stops at the tab bar of a multi-question form the same way", async () => {
    const tabBar = (await screen("two-tab2")).find((l) => l.trim().startsWith("Ask  "));
    expect(tabBar).toBeDefined();
    const lines = (await screen("long-question")).map((l) =>
      l.trim().startsWith("Ask · ") ? (tabBar as string) : l,
    );
    expect(lines).toContain(tabBar);
    expect(detectQuestionFromScreen(lines)?.questions[0].question).toMatch(/^Commit it with this/);
  });

  it.each([
    ["Submit answers", "Wait"],
    ["Submit answers", "Cancel", "Type something else"],
  ])("a model question offering %s / %s is not the review screen", (...labels) => {
    const lines = [
      "Send the form?",
      "",
      ...labels.map((label, i) => `${i === 0 ? "❯" : " "} ${i + 1}. ${label}`),
      "",
      "↑/↓ to navigate · enter to select · esc to cancel",
    ];
    expect(detectQuestionFromScreen(lines)?.questions[0].question).toBe("Send the form?");
  });

  it("finds the chat row only where the CLI paints one", async () => {
    expect(isChatRowOnScreen(await screen("menu", "2.1.328"))).toBe(true);
    expect(isChatRowOnScreen(await screen("single"))).toBe(false);
  });

  it("leaves another dialog's 'enter to confirm' footer alone", async () => {
    const lines = await screen("auto-mode-dialog");
    expect(lines.some((l) => l.includes("enter to confirm · esc to cancel"))).toBe(true);
    expect(isQuestionMenuOnScreen(lines)).toBe(false);
    expect(detectPickerScreen(lines) ?? detectGateScreen(lines)).not.toBeNull();
  });

  // At 50 columns the footer drops "↑/↓ to navigate", which every other row has.
  it.each([
    ["50x40-odd-tab2", "space to toggle · esc to cancel"],
    ["50x40-odd-tab4-type-row", "enter to confirm · ctrl+g to edit"],
  ])("%s (%s) is an open question menu on a narrow terminal", async (name, footer) => {
    const lines = await screen(name, "2.1.345", 50);
    expect(lines.some((l) => l.trim().startsWith(footer))).toBe(true);
    expect(isQuestionMenuOnScreen(lines)).toBe(true);
    expect(detectQuestionFromScreen(lines)?.questions[0].multiSelect).toBe(true);
    expect(detectGateScreen(lines)).toBeNull();
    expect(detectPickerScreen(lines)).toBeNull();
    expect(detectStartupChoiceGate(lines)).toBeNull();
  });

  it.each(["120x14-tab1", "120x14-tab2"])("%s hides options, so it opens no card", async (name) => {
    const lines = await screen(name, "2.1.345", 120, 14);
    expect(lines.some((l) => /more lines? · \+\d+ more options/.test(l))).toBe(true);
    expect(isUnreadableQuestionForm(lines)).toBe(true);
    expect(detectQuestionFromScreen(lines)).toBeNull();
  });
});
