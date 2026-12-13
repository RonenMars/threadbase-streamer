// The multi-question driver sends a key only when this parser can say exactly
// which tab is up, where the cursor is and what is ticked. Replays real Claude
// Code 2.1.332 and 2.1.345 recordings, read the way getOutputLines reads them.

import { Terminal } from "@xterm/headless";
import { readFileSync } from "fs";
import { join } from "path";
import { readFormScreen } from "../src/services/questions/readFormScreen";
import type { AskQuestion } from "../src/types";

async function screen(name: string, cols = 120, rows = 40, version = "2.1.332"): Promise<string[]> {
  const raw = readFileSync(
    join(__dirname, "fixtures", "ask-user-question", `claude-${version}-${name}.raw`),
    "utf8",
  );
  const term = new Terminal({ cols, rows, allowProposedApi: true });
  await new Promise<void>((resolve) => term.write(raw, resolve));
  const lines: string[] = [];
  for (let y = 0; y < term.buffer.active.length; y++) {
    lines.push(term.buffer.active.getLine(y)?.translateToString(true) ?? "");
  }
  term.dispose();
  while (lines.at(-1) === "") lines.pop();
  return lines.slice(-rows);
}

const q = (question: string, labels: string[], multiSelect = false): AskQuestion => ({
  question,
  header: "",
  multiSelect,
  options: labels.map((label) => ({ label, description: "" })),
});

const FRUIT = q("Pick a fruit?", ["Apple", "Pear", "Plum"]);
const DRINK = q("Pick a drink?", ["Tea", "Coffee", "Water"]);
const TWO = [FRUIT, DRINK];
const SINGLE_MULTI = [FRUIT, q("Pick toppings?", ["Salt", "Pepper", "Honey", "Mint"], true)];
const FOUR = [
  FRUIT,
  q("Pick toppings?", ["Salt", "Pepper", "Honey"], true),
  DRINK,
  q("Pick sides?", ["Rice", "Beans", "Corn"], true),
];
const SLOTS = ["first", "second"].map((slot) =>
  q(`Pick one for the ${slot} slot?`, ["Alpha", "Beta", "Gamma"]),
);
const clauses = Array.from(
  { length: 10 },
  (_, i) =>
    `Clause ${i + 1} says the sample orchard keeps careful notes about every basket of fruit it packs.`,
).join(" ");
const LONG = [
  q(`${clauses} Which fruit should be packed first?`, ["Apple", "Pear", "Plum"]),
  q(`${clauses} Which toppings should be added?`, ["Salt", "Pepper", "Honey"], true),
];

const none = (n: number) => Array<boolean>(n).fill(false);
const tab = (index: number, cursor: number, checked: boolean[]) => ({
  kind: "tab",
  index,
  cursor,
  checked,
});

describe("readFormScreen on a question tab", () => {
  it.each([
    ["two-single-tab1", TWO, tab(0, 0, none(3))],
    ["two-single-tab2-after-enter", TWO, tab(1, 0, none(3))],
    ["two-single-tab1-answered-revisit", TWO, tab(0, 1, none(3))],
    ["four-tab1", FOUR, tab(0, 0, none(3))],
    ["four-tab2-multi-next-row", FOUR, tab(1, 0, none(3))],
    ["single-multi-tab2-multi-last", SINGLE_MULTI, tab(1, 0, none(4))],
    ["single-multi-tab2-toggled", SINGLE_MULTI, tab(1, 2, [true, false, true, false])],
    // The unnumbered Next/Submit row sits one past "Type something" (index 4).
    ["single-multi-tab2-cursor-on-submit-row", SINGLE_MULTI, tab(1, 5, [true, false, true, false])],
    ["single-multi-tab2-revisit-after-tab1", SINGLE_MULTI, tab(1, 0, [true, false, true, false])],
    ["same-header-tab1", SLOTS, tab(0, 0, none(3))],
    ["same-header-tab2", SLOTS, tab(1, 0, none(3))],
    ["long-question-tab1", LONG, tab(0, 0, none(3))],
    ["long-question-tab2", LONG, tab(1, 0, none(3))],
  ])("reads %s", async (name, questions, expected) => {
    expect(readFormScreen(await screen(name), questions)).toEqual(expected);
  });

  it.each([
    ["50x40-four-tab1", tab(0, 0, none(3))],
    ["50x40-four-tab4", tab(3, 0, none(3))],
  ])("reads %s, with cut headers and a wrapped footer", async (name, expected) => {
    expect(readFormScreen(await screen(name, 50), FOUR)).toEqual(expected);
  });

  it("reads a cursor on Type something and on Chat about this", async () => {
    const lines = await screen("two-single-tab1");
    const moveTo = (row: RegExp) =>
      lines.map((l) => (row.test(l) ? l.replace(/^ {2}/, "❯ ") : l.replace(/^❯ /, "  ")));
    expect(readFormScreen(moveTo(/Type something/), TWO)).toEqual(tab(0, 3, none(3)));
    expect(readFormScreen(moveTo(/Chat about this/), TWO)).toEqual(tab(0, 4, none(3)));
  });

  it("matches a label that wraps onto a second row", async () => {
    const lines = (await screen("two-single-tab1")).flatMap((l) =>
      l.includes("2. Pear") ? ["  2. Pe", "     ar"] : [l],
    );
    expect(readFormScreen(lines, TWO)).toEqual(tab(0, 0, none(3)));
  });
});

describe("readFormScreen refuses a tab it cannot vouch for", () => {
  const withOptions = (labels: string[]) => [q("Pick a fruit?", labels), DRINK];

  it.each([
    ["another form's questions", SLOTS],
    ["a form with more questions than the tab bar shows", [...TWO, q("Pick again?", ["A", "B"])]],
    ["a changed label", withOptions(["Apple", "Peach", "Plum"])],
    ["a label that only starts the same", withOptions(["Apple", "Pea", "Plum"])],
    ["one option fewer than on screen", withOptions(["Apple", "Pear"])],
    ["one option more than on screen", withOptions(["Apple", "Pear", "Plum", "Fig"])],
    ["a multi-select where the screen has no checkboxes", [{ ...FRUIT, multiSelect: true }, DRINK]],
    ["two questions with the same text", [FRUIT, FRUIT]],
  ])("%s", async (_what, questions) => {
    expect(readFormScreen(await screen("two-single-tab1"), questions)).toBeNull();
  });

  it("a single-select where the screen has checkboxes", async () => {
    const lines = await screen("single-multi-tab2-multi-last");
    const questions = [FRUIT, { ...SINGLE_MULTI[1], multiSelect: false }];
    expect(readFormScreen(lines, questions)).toBeNull();
  });

  const edited = async (edit: (lines: string[]) => string[]) =>
    readFormScreen(edit(await screen("two-single-tab1")), TWO);

  it("a form with later output under it (stale scrollback)", async () => {
    expect(await edited((l) => [...l, "one", "two", "three"])).toBeNull();
  });

  it("no cursor", async () => {
    expect(await edited((l) => l.map((x) => x.replace("❯ 1.", "  1.")))).toBeNull();
  });

  it("two cursors", async () => {
    expect(await edited((l) => l.map((x) => x.replace("  2. Pear", "❯ 2. Pear")))).toBeNull();
  });

  it("no tab bar", async () => {
    expect(await edited((l) => l.filter((x) => !x.includes("✔ Submit")))).toBeNull();
  });

  it("a plain prompt", () => {
    expect(readFormScreen(["Done.", "", "❯ "], TWO)).toBeNull();
  });
});

describe("readFormScreen on a form that cannot be read as painted", () => {
  it.each([
    ["overflow-tab1", 40],
    ["overflow-tab2", 40],
    ["120x24-overflow-tab2", 24],
    ["120x24-overflow-back-to-tab1", 24],
  ])("calls %s scrolled", async (name, rows) => {
    expect(readFormScreen(await screen(name, 120, rows), TWO)).toEqual({ kind: "scrolled" });
  });

  it.each([
    ["preview-tab1", 120],
    ["preview-revisit", 120],
    ["preview-cursor-on-chat", 120],
    ["80x40-preview-tab1", 80],
  ])("calls %s a preview form", async (name, cols) => {
    expect(readFormScreen(await screen(name, cols), TWO)).toEqual({ kind: "preview" });
  });

  it("calls a review whose top is off screen scrolled", async () => {
    const lines = await screen("four-review-after-burst");
    expect(readFormScreen(lines.slice(-6), FOUR)).toEqual({ kind: "scrolled" });
  });
});

describe("readFormScreen on the review screen", () => {
  const review = (answers: (string | null)[], unanswered = false, cursor = "submit") => ({
    kind: "review",
    answers,
    unanswered,
    cursor,
  });

  // Answers come back with all whitespace removed, since a long one wraps.
  it.each([
    ["two-single-review", TWO, review(["Pear", "Water"])],
    ["single-multi-review", SINGLE_MULTI, review(["Apple", "Salt,Honey"])],
    ["four-review-after-burst", FOUR, review(["Pear", "Salt,Honey", "Water", "Beans"])],
    ["four-review-partial", FOUR, review(["Pear", "Salt", null, null], true)],
    ["four-review-unanswered", FOUR, review([null, null, null, null], true)],
  ])("reads %s", async (name, questions, expected) => {
    expect(readFormScreen(await screen(name), questions)).toEqual(expected);
  });

  const edited = async (edit: (lines: string[]) => string[]) =>
    readFormScreen(edit(await screen("two-single-review")), TWO);

  it("reads a cursor on Cancel", async () => {
    const read = await edited((l) =>
      l.map((x) => x.replace("❯ 1.", "  1.").replace("  2. Cancel", "❯ 2. Cancel")),
    );
    expect(read).toEqual(review(["Pear", "Water"], false, "cancel"));
  });

  it("joins an answer that wraps", async () => {
    const read = await edited((l) =>
      l.flatMap((x) => (x.includes("→ Pear") ? ["   → Pe", "     ar"] : [x])),
    );
    expect(read).toEqual(review(["Pear", "Water"]));
  });

  it("refuses a question that is not in the form", async () => {
    expect(await edited((l) => l.map((x) => x.replace("drink?", "snack?")))).toBeNull();
  });

  it("refuses a review with later output under it", async () => {
    expect(await edited((l) => [...l, "Thinking"])).toBeNull();
  });
});

describe("readFormScreen fails closed on each part it checks", () => {
  const edited = async (name: string, questions: AskQuestion[], edit: (l: string[]) => string[]) =>
    readFormScreen(edit(await screen(name)), questions);
  const replace = (from: string | RegExp, to: string) => (lines: string[]) =>
    lines.map((l) => l.replace(from, to));
  const without = (row: RegExp) => (lines: string[]) => lines.filter((l) => !row.test(l));
  const after = (row: string, added: string) => (lines: string[]) =>
    lines.flatMap((l) => (l.includes(row) ? [l, added] : [l]));
  const unmarked = replace("❯ 1.", "  1.");
  const multi = (edit: (l: string[]) => string[]) =>
    edited("single-multi-tab2-multi-last", SINGLE_MULTI, edit);

  it.each([
    ["no Chat about this row", without(/Chat about this/)],
    ["another row where Chat about this belongs", replace("Chat about this", "Something else")],
    ["another row where Type something belongs", replace("Type something", "Something else")],
    ["a second cursor off the option rows", after("2. Pear", "     ❯ stray")],
    [
      "a cursor only off the option rows",
      (l: string[]) => after("2. Pear", "     ❯ x")(unmarked(l)),
    ],
  ])("a tab with %s", async (_what, edit) => {
    expect(await edited("two-single-tab1", TWO, edit)).toBeNull();
  });

  it("reads a cursor on Chat about this under a multi-select", async () => {
    const read = await multi((l) =>
      unmarked(l).map((x) => (x.includes("Chat about this") ? x.replace(/^ {2}/, "❯ ") : x)),
    );
    expect(read).toEqual(tab(1, 6, none(4)));
  });

  it("a multi-select without its Next row", async () => {
    expect(await multi(without(/^\s*(?:❯)?\s*(?:Next|Submit)\s*$/))).toBeNull();
  });

  it("another menu that ends in Cancel", () => {
    expect(readFormScreen(["Delete it?", "❯ 1. Yes", "  2. Cancel"], TWO)).toBeNull();
  });

  const review = (edit: (l: string[]) => string[]) => edited("two-single-review", TWO, edit);

  it("a review for a form with more questions than its tab bar shows", async () => {
    const lines = await screen("two-single-review");
    expect(readFormScreen(lines, [...TWO, q("Pick again?", ["A", "B"])])).toBeNull();
  });

  it.each([
    ["a question listed twice", replace("Pick a drink?", "Pick a fruit?")],
    ["two cursors", replace("  2. Cancel", "❯ 2. Cancel")],
    ["no cursor", unmarked],
    ["a row it does not know", after("Review your answers", "  Something new")],
  ])("a review with %s", async (_what, edit) => {
    expect(await review(edit)).toBeNull();
  });

  it("joins a review question that wraps", async () => {
    const read = await review((l) =>
      l.flatMap((x) =>
        x.includes("Pick a fruit?") ? [x.replace(" fruit?", ""), "   fruit?"] : [x],
      ),
    );
    expect(read).toMatchObject({ kind: "review", answers: ["Pear", "Water"] });
  });
});

// 2.1.345 repaints the form: a bar that names each question, no "Chat about
// this" row, and a review that lists every question by its header.
describe("readFormScreen on Claude Code 2.1.345", () => {
  const at345 = (name: string) => {
    const [, cols, rows] = /^(\d+)x(\d+)-/.exec(name) ?? [];
    return screen(name, Number(cols ?? 120), Number(rows ?? 40), "2.1.345");
  };
  const h = (header: string, question: string, labels: string[], multiSelect = false) => ({
    ...q(question, labels, multiSelect),
    header,
  });
  const THREE = [
    h("Fruit", "Pick a fruit?", ["Apple", "Pear"]),
    h("Toppings", "Pick toppings?", ["Salt", "Pepper", "Honey, raw"], true),
    h("Size", "Pick a size?", ["Small", "Large"]),
  ];
  const ODD = [
    h("Very long hea", "Pick a title?", ['Say "hi", twice', "Plain"]),
    h("Words used", "Pick words?", ['The "best" one', "One, two", 'Both "a", b'], true),
    h("Drink, hot?", "Pick a drink?", ["Tea, green", "Not answered"]),
    h("Sides", "Pick sides?", ["Rice", "Beans"], true),
  ];
  const DEPLOY = [
    h(
      "Deploy",
      "Which of the two deployment strategies that we discussed earlier should the release pipeline use for the production cluster next week?",
      ["Blue green deployment with a manual approval step before traffic moves over", "Canary"],
    ),
    h(
      "Deploy",
      "Which extra checks should run before each of the production releases goes out to all of the users?",
      ["Run the complete end to end test suite on staging", "Lint"],
      true,
    ),
  ];
  const TALL = [
    h("Fruit", "Pick a fruit?", ["Apple", "Pear", "Plum", "Fig"]),
    h("Toppings", "Pick toppings?", ["Salt", "Pepper", "Honey", "Mint"], true),
  ];
  const review = (answers: (string | null)[], cursor = "submit") => ({
    kind: "review",
    answers,
    unanswered: answers.includes(null),
    cursor,
  });
  const ODD_ANSWERS = [
    'Say"hi",twice',
    '"The\\"best\\"one","One,two","Both\\"a\\",b"',
    "Tea,green",
    "Rice",
  ];

  it.each([
    ["three-tab1", THREE, tab(0, 0, none(2))],
    ["three-tab1-revisit", THREE, tab(0, 1, none(2))],
    ["three-tab2-toggled", THREE, tab(1, 2, [true, false, true])],
    // The unnumbered Next row sits one past "Type something else" (index 2).
    ["odd-tab4-next-row", ODD, tab(3, 3, [true, false])],
    ["50x40-odd-tab2", ODD, tab(1, 2, [true, true, true])],
    ["50x40-odd-tab4-type-row", ODD, tab(3, 2, [true, false])],
    ["50x40-same-header-tab1", DEPLOY, tab(0, 0, none(2))],
    ["50x40-same-header-tab2", DEPLOY, tab(1, 1, [true, true])],
    ["three-review-partial", THREE, review(["Pear", 'Salt,"Honey,raw"', null])],
    ["three-review", THREE, review(["Pear", 'Salt,"Honey,raw"', "Small"])],
    ["odd-review", ODD, review(ODD_ANSWERS)],
    ["odd-review-cancel", ODD, review(ODD_ANSWERS, "cancel")],
    ["50x40-odd-review", ODD, review(ODD_ANSWERS)],
    ["50x40-same-header-review-unanswered", DEPLOY, review([null, null])],
    [
      "50x40-same-header-review",
      DEPLOY,
      review([
        "Bluegreendeploymentwithamanualapprovalstepbeforetrafficmovesover",
        "Runthecompleteendtoendtestsuiteonstaging,Lint",
      ]),
    ],
    ["120x14-tab1", TALL, { kind: "scrolled" }],
    ["120x14-tab2", TALL, { kind: "scrolled" }],
    ["120x14-review", TALL, { kind: "scrolled" }],
    ["three-submitted", THREE, null],
    // Free text in the answer row: an arrow would move its text cursor.
    ["typed-tab1", THREE, null],
  ])("reads %s", async (name, questions, expected) => {
    expect(readFormScreen(await at345(name), questions)).toEqual(expected);
  });

  const edited = async (name: string, edit: (l: string) => string | string[], questions = THREE) =>
    readFormScreen((await at345(name)).flatMap(edit), questions);
  const swap = (from: string, to: string) => (l: string) => l.replace(from, to);

  it.each([
    ["a question the prompt lacks", THREE.slice(0, 2)],
    ["one question fewer", [...THREE, h("More", "More?", ["A", "B"])]],
    ["another header", [THREE[0], THREE[1], { ...THREE[2], header: "Sizes" }]],
    ["the questions in another order", [THREE[1], THREE[0], THREE[2]]],
  ])("refuses a bar with %s", async (_what, questions) => {
    expect(readFormScreen(await at345("three-tab1"), questions)).toBeNull();
    expect(readFormScreen(await at345("three-review"), questions)).toBeNull();
  });

  it.each([
    ["no Next row", (l: string) => (l.trim() === "Next" ? [] : [l])],
    ["two Next rows", (l: string) => (l.trim() === "Next" ? [l, l] : [l])],
    ["no free-text row", swap("Type something else", "Something else")],
    ["two cursors", swap("  1. [✔] Salt", "❯ 1. [✔] Salt")],
    ["a changed label", swap("Pepper", "Paprika")],
  ])("refuses a tab with %s", async (_what, edit) => {
    expect(await edited("three-tab2-toggled", edit)).toBeNull();
  });

  it.each([
    ["no cursor", swap("❯ 1.", "  1.")],
    ["two cursors", swap("  2. Cancel", "❯ 2. Cancel")],
    ["an answer under another header", swap("Size:  ", "Sides: ")],
    ["a missing answer row", (l: string) => (l.includes("Size:") ? [] : [l])],
    ["a row it does not know", (l: string) => (l.includes("Size:") ? [l, "Note"] : [l])],
    ["a row before the first answer", (l: string) => (l.includes("Fruit:") ? ["   x", l] : [l])],
    ["an answer the bar does not tick", swap("Size ✔", "Size")],
  ])("refuses a review with %s", async (_what, edit) => {
    expect(await edited("three-review", edit)).toBeNull();
  });

  it("takes an option called Not answered as an answer when the bar ticks it", async () => {
    const read = await edited("odd-review", swap("Tea, green", "Not answered"), ODD);
    expect(read).toMatchObject({ unanswered: false, answers: { 2: "Notanswered" } });
  });

  it("refuses a review without its bar", async () => {
    const lines = await at345("three-review");
    const bar = lines.findIndex((l) => l.startsWith("  Ask  "));
    expect(readFormScreen(lines.slice(bar), THREE)?.kind).toBe("review");
    expect(readFormScreen(lines.slice(bar + 1), THREE)).toBeNull();
  });

  it("refuses a form with later output under it", async () => {
    for (const name of ["three-tab1", "three-review"]) {
      const lines = await at345(name);
      while (lines.at(-1)?.trim() === "") lines.pop();
      expect(readFormScreen([...lines, "one", "two", "three"], THREE), name).toBeNull();
    }
  });
});
