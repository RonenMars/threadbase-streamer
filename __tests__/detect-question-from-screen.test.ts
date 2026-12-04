import { describe, expect, it } from "vitest";
import {
  detectQuestionFromScreen,
  isLossyViewOf,
  isQuestionMenuOnScreen,
  isSubmitConfirmationScreen,
  questionContentKey,
} from "../src/services/questions/detectQuestionFromScreen";
import {
  MULTI_SELECT_SCREEN,
  MULTI_SELECT_SCREEN_B,
  MULTI_SELECT_SCREEN_B_TOGGLED,
  MULTI_SELECT_SCREEN_TOGGLED,
} from "./fixtures/row7-multi-select-screen";

// The multi-question TUI's final confirmation screen.
const SUBMIT_SCREEN = [
  "Ready to submit your answers?",
  "❯ 1. Submit answers",
  "  2. Cancel",
  "Enter to select · Esc to cancel",
];

// A rendered AskUserQuestion menu — the exact shape that has NO JSONL yet and
// was previously dumped as raw TUI text in the mobile chat.
//
// The escape hatch is numbered 4, not 6: a real menu enumerates 1..n, as
// REAL_MENU below (a live pty.prompt_detect capture) shows with its contiguous
// 1-6. This fixture is that menu compressed to four rows, and it used to keep
// the escape hatch's original "6." — reading as a gap no render produces.
// Nothing here depends on the numbers (this detector maps rows to labels, and
// answers are positional keystrokes), but the gap was taken as evidence that
// real menus skip numbers, which is why tb-mobile's copy of it nearly blocked
// the numbering guard in threadbase-mobile#1022. Don't restore the 6.
const MENU = [
  "╭──────────────────────────────────────────────╮",
  "Which area are you focused on?",
  "❯ 1. macOS / Chrome",
  "  2. iOS / Safari",
  "  3. Android",
  "  4. Chat about this",
  "Enter to select · Tab/Arrow keys to navigate · Esc to cancel",
  "╰──────────────────────────────────────────────╯",
];

// The real on-device rendered tail: 6 options, each with a wrapped description
// line, and a box-border row inserted between option 5 and 6. Captured from the
// streamer's pty.prompt_detect diagnostic during a live multi-question flow.
const REAL_MENU = [
  "Which area of your projects do you want to focus on?",
  "❯ 1. iOS (PockeDev, Schedulock, Tabby)",
  "     Native Swift apps.",
  "  2. Dev Tools (Culler, wo, ghost-complete)",
  "     Rust PTY proxy for Ghostty autocomplete.",
  "  3. Libs (Gitty + libgit2 fork)",
  "     Swift package wrapping libgit2 with async API for iOS/macOS. Has its own docs site (gittykit.dev). Foundation for",
  "     PockeDev.",
  "  4. Browser/Web (WebRuler, Ghostty Config, botik)",
  "     WebRuler is a Chrome extension for alignment checking, Ghostty Config is a Svelte visual config tool, botik is your",
  "     multi-channel AI assistant on Fly.io.",
  "  5. Type something.",
  "────────────────────────────────────────────────────────────────────────────",
  "  6. Chat about this",
  "Enter to select · Tab/Arrow keys to navigate · Esc to cancel",
];

describe("detectQuestionFromScreen", () => {
  it("parses the real on-device menu: wrapped descriptions + a border between options", () => {
    const r = detectQuestionFromScreen(REAL_MENU);
    expect(r).not.toBeNull();
    expect(r?.questions[0].question).toBe("Which area of your projects do you want to focus on?");
    expect(r?.questions[0].options.map((o) => o.label)).toEqual([
      "iOS (PockeDev, Schedulock, Tabby)",
      "Dev Tools (Culler, wo, ghost-complete)",
      "Libs (Gitty + libgit2 fork)",
      "Browser/Web (WebRuler, Ghostty Config, botik)",
      "Type something.",
      "Chat about this",
    ]);
  });

  it("detects a ?-suffixed menu with no ❯-required Format-1/2 match", () => {
    const r = detectQuestionFromScreen(MENU);
    expect(r).not.toBeNull();
    expect(r?.questions).toHaveLength(1);
    expect(r?.questions[0].question).toBe("Which area are you focused on?");
    expect(r?.questions[0].options.map((o) => o.label)).toEqual([
      "macOS / Chrome",
      "iOS / Safari",
      "Android",
      "Chat about this",
    ]);
    // Mapped to the AskQuestion shape so the existing QuestionCard renders it.
    expect(r?.questions[0].header).toBe("");
    expect(r?.questions[0].multiSelect).toBe(false);
  });

  it("detects a menu drawn inside a box (│ gutters on every row)", () => {
    const boxed = [
      "╭──────────────────────────────────────╮",
      "│ Which area are you focused on?        │",
      "│ ❯ 1. macOS / Chrome                   │",
      "│   2. iOS / Safari                     │",
      "│ Enter to select · Esc to cancel       │",
      "╰──────────────────────────────────────╯",
    ];
    const r = detectQuestionFromScreen(boxed);
    expect(r?.questions[0].question).toBe("Which area are you focused on?");
    expect(r?.questions[0].options.map((o) => o.label)).toEqual(["macOS / Chrome", "iOS / Safari"]);
  });

  it("returns null without the 'Enter to select' footer (not a menu)", () => {
    const noFooter = MENU.filter((l) => !/Enter to select/.test(l));
    expect(detectQuestionFromScreen(noFooter)).toBeNull();
  });

  it("returns null for a permission gate (Yes/No options), leaving it to OSC 777", () => {
    const gate = [
      "Do you want to proceed?",
      "❯ 1. Yes",
      "  2. No",
      "Enter to select · Esc to cancel",
    ];
    expect(detectQuestionFromScreen(gate)).toBeNull();
  });

  // Live Claude Code AskUserQuestion: header painted between the "?" line and
  // the options, and the recommended choice starts with "Yes," — both used to
  // make detectQuestionFromScreen return null (no card; permission path skipped
  // because of the Ask footer).
  it("detects a commit-approval menu with a header line and Yes,-prefixed options", () => {
    const commitApproval = [
      "OK to commit with this message and diff?",
      "☐ Commit approval",
      "❯ 1. Yes, commit (Recommended)",
      "     Commit exactly as shown: fix(tags): unwrap pasted_content",
      "  2. Let me edit the message first",
      "     I want to change the commit message before committing",
      "  3. Don't commit yet",
      "     Hold off — I want to review something else first",
      "  4. Type something.",
      "  5. Chat about this",
      "Enter to select · Tab/Arrow keys to navigate · Esc to cancel",
    ];
    const r = detectQuestionFromScreen(commitApproval);
    expect(r).not.toBeNull();
    expect(r?.questions[0].question).toBe("OK to commit with this message and diff?");
    expect(r?.questions[0].options.map((o) => o.label)).toEqual([
      "Yes, commit (Recommended)",
      "Let me edit the message first",
      "Don't commit yet",
      "Type something.",
      "Chat about this",
    ]);
    expect(r?.questions[0].multiSelect).toBe(false);
  });

  // A question wider than the terminal wraps; only the last row ends in "?".
  // Taking that row alone put "smallest fix with a test and all three suites?"
  // on the phone instead of the whole question.
  it("joins a question that wraps across terminal rows", () => {
    const wrapped = [
      "Some earlier output",
      "",
      "☐ Plan",
      "Approve this plan: worktree, simulator repro with a tall-message fixture, bisect",
      "selectable/font/FlashList, then the smallest fix with a test and all three suites?",
      "❯ 1. Approve plan",
      "  2. Repro only first",
      "  3. Stop here",
      "Enter to select · ↑/↓ to navigate · Esc to cancel",
    ];
    const r = detectQuestionFromScreen(wrapped);
    expect(r?.questions[0].question).toBe(
      "Approve this plan: worktree, simulator repro with a tall-message fixture, bisect selectable/font/FlashList, then the smallest fix with a test and all three suites?",
    );
  });

  it("does not pull the header chip or earlier output into a wrapped question", () => {
    const r = detectQuestionFromScreen([
      "unrelated prose above",
      "☐ Area",
      "Which area are you",
      "focused on?",
      "❯ 1. macOS",
      "  2. iOS",
      "Enter to select · Esc to cancel",
    ]);
    expect(r?.questions[0].question).toBe("Which area are you focused on?");
  });

  // Real screen from a phone report: each option has an indented description,
  // some wrapped onto a second row, and the built-in escape options have none.
  it("attaches each option's description, joining wrapped rows", () => {
    const r = detectQuestionFromScreen([
      "☐ Plan",
      "Approve this plan?",
      "❯ 1. Approve plan",
      "     Create the worktree, boot a simulator, reproduce and bisect,",
      "  then fix and test.",
      "  2. Repro only first",
      "     Do steps 1-3 and report which cause is confirmed before I",
      "  touch any source.",
      "  3. Stop here",
      "     Do nothing further.",
      "  4. Type something.",
      "  5. Chat about this",
      "Enter to select · ↑/↓ to navigate · Esc to cancel",
    ]);
    expect(r?.questions[0].options).toEqual([
      {
        label: "Approve plan",
        description:
          "Create the worktree, boot a simulator, reproduce and bisect, then fix and test.",
      },
      {
        label: "Repro only first",
        description: "Do steps 1-3 and report which cause is confirmed before I touch any source.",
      },
      { label: "Stop here", description: "Do nothing further." },
      { label: "Type something.", description: "", terminalRow: "other" },
      { label: "Chat about this", description: "", terminalRow: "chat" },
    ]);
  });

  // Multi-question form: a tab bar sits directly above the (boxed, wrapped)
  // question with no blank line, and the question text must not swallow it.
  it("keeps the tab bar and earlier prose out of a wrapped question", () => {
    const r = detectQuestionFromScreen([
      "Planning: /Users/example/.claude/plans/some-plan.md",
      "← ☒ Scope ☐ Transcript ✔ Submit →",
      "│ The transcript for session f3aba461 lives under ~/.claude,",
      "│ outside my boundary, so I haven't read",
      "│ it. How do you want to ground the design in it?",
      "❯ 1. Design from code only",
      "     Use the screenshot and the parser code.",
      "  2. I'll copy excerpts in",
      "     You drop a trimmed JSONL excerpt into a path and I use that as",
      "     the fixture shape.",
      "  3. Type something.",
      "  4. Chat about this",
      "Enter to select · Tab/Arrow keys to navigate · Esc to cancel",
    ]);
    expect(r?.questions[0].question).toBe(
      "The transcript for session f3aba461 lives under ~/.claude, outside my boundary, so I haven't read it. How do you want to ground the design in it?",
    );
    expect(r?.questions[0].options.map((o) => o.description)).toEqual([
      "Use the screenshot and the parser code.",
      "You drop a trimmed JSONL excerpt into a path and I use that as the fixture shape.",
      "",
      "",
    ]);
  });

  it("returns null when the header doesn't end with '?'", () => {
    const statusy = [
      "Sonnet 4.6 | ~/Desktop/dev/apps",
      "❯ 1. macOS / Chrome",
      "  2. iOS / Safari",
      "Enter to select · Esc to cancel",
    ];
    expect(detectQuestionFromScreen(statusy)).toBeNull();
  });

  it("parses the 'Ready to submit your answers?' confirmation as a card (Submit answers / Cancel)", () => {
    const r = detectQuestionFromScreen(SUBMIT_SCREEN);
    expect(r).not.toBeNull();
    expect(r?.questions[0].question).toBe("Ready to submit your answers?");
    expect(r?.questions[0].options.map((o) => o.label)).toEqual(["Submit answers", "Cancel"]);
  });
});

describe("isSubmitConfirmationScreen", () => {
  it("detects the submit-confirmation screen", () => {
    expect(isSubmitConfirmationScreen(SUBMIT_SCREEN)).toBe(true);
  });

  it("is false for a normal AskUserQuestion menu", () => {
    expect(isSubmitConfirmationScreen(MENU)).toBe(false);
  });

  it("is false when the Ask footer is absent", () => {
    const noFooter = SUBMIT_SCREEN.filter((l) => !/Enter to select/.test(l));
    expect(isSubmitConfirmationScreen(noFooter)).toBe(false);
  });
});

describe("questionContentKey", () => {
  it("is stable for the same question+options regardless of source", () => {
    const detected = detectQuestionFromScreen(MENU);
    expect(detected).not.toBeNull();
    const fromScreen = detected?.questions ?? [];
    // Same content as JSONL would yield (header/description differ but the key
    // only uses question text + labels).
    const fromJsonl = [
      {
        question: "Which area are you focused on?",
        header: "Area",
        multiSelect: false,
        options: [
          { label: "macOS / Chrome", description: "desktop" },
          { label: "iOS / Safari", description: "" },
          { label: "Android", description: "" },
          { label: "Chat about this", description: "" },
        ],
      },
    ];
    expect(questionContentKey(fromScreen)).toBe(questionContentKey(fromJsonl));
  });
});

// #721: the screen→contract mapper published this multi-select form as a
// single-select prompt, so POST /answer wrote a bare "\r" into it — which the
// TUI reads as "toggle the highlighted checkbox", not "submit". These are the
// four rendered screens captured from the reproduction rig.
const CAPTURES: Array<[string, string[]]> = [
  ["row 7, unticked", MULTI_SELECT_SCREEN],
  ["row 7, after a tick", MULTI_SELECT_SCREEN_TOGGLED],
  ["row 7b, unticked", MULTI_SELECT_SCREEN_B],
  ["row 7b, after a tick", MULTI_SELECT_SCREEN_B_TOGGLED],
];

describe("multi-select shape classification (#721)", () => {
  it.each(CAPTURES)(
    "classifies the captured multi-select form as multiSelect, never single (%s)",
    (_name, screen) => {
      const r = detectQuestionFromScreen(screen);
      expect(r).not.toBeNull();
      expect(r?.questions).toHaveLength(1);
      expect(r?.questions[0].multiSelect).toBe(true);
      expect(r?.questions[0].multiSelectUnverified).toBeUndefined(); // a readable checkbox
    },
  );

  it("strips checkbox markers from option labels", () => {
    const unticked = detectQuestionFromScreen(MULTI_SELECT_SCREEN);
    expect(unticked?.questions[0].options.map((o) => o.label)).toEqual([
      "Python",
      "JavaScript",
      "Type something",
      "Chat about this",
    ]);
    // The ticked marker too, not just the empty box.
    const ticked = detectQuestionFromScreen(MULTI_SELECT_SCREEN_TOGGLED);
    expect(ticked?.questions[0].options.map((o) => o.label)).toEqual([
      "Python",
      "JavaScript",
      "Type something",
      "Chat about this",
    ]);
  });

  it("refuses an unrecognised bracketed marker instead of guessing single-select", () => {
    // Neither "[?]" nor "( )" is a marker we know how to read. Matching known
    // glyphs alone is a positive detector, so an unfamiliar marker would fall
    // through to single-select — which is the defect itself. An unreadable
    // marker therefore lands in the unanswerable bucket, and because we do not
    // know the token IS a marker, the label is left exactly as rendered.
    const unknown = [
      "Pick one?",
      "❯ 1. [?] Foo",
      "  2. ( ) Bar",
      "Enter to select · Esc to cancel",
    ];
    const r = detectQuestionFromScreen(unknown);
    expect(r?.questions[0].multiSelect).toBe(true);
    expect(r?.questions[0].multiSelectUnverified).toBe(true);
    expect(r?.questions[0].options.map((o) => o.label)).toEqual(["[?] Foo", "( ) Bar"]);
  });

  // Positive control. A classifier that called everything multi-select would
  // satisfy every test above while breaking every menu that works today, so
  // this is the one that has to keep passing exactly as it did before.
  it("leaves genuine single-select menus single, with their labels untouched", () => {
    const menu = detectQuestionFromScreen(MENU);
    expect(menu?.questions[0].multiSelect).toBe(false);
    expect(menu?.questions[0].options.map((o) => o.label)).toEqual([
      "macOS / Chrome",
      "iOS / Safari",
      "Android",
      "Chat about this",
    ]);
    const real = detectQuestionFromScreen(REAL_MENU);
    expect(real?.questions[0].multiSelect).toBe(false);
    expect(real?.questions[0].options.map((o) => o.label)).toEqual([
      "iOS (PockeDev, Schedulock, Tabby)",
      "Dev Tools (Culler, wo, ghost-complete)",
      "Libs (Gitty + libgit2 fork)",
      "Browser/Web (WebRuler, Ghostty Config, botik)",
      "Type something.",
      "Chat about this",
    ]);
    const submit = detectQuestionFromScreen(SUBMIT_SCREEN);
    expect(submit?.questions[0].multiSelect).toBe(false);
    expect(submit?.questions[0].options.map((o) => o.label)).toEqual(["Submit answers", "Cancel"]);
    // And a permission gate is still nobody's structured question.
    const gate = [
      "Do you want to proceed?",
      "❯ 1. Yes",
      "  2. No",
      "Enter to select · Esc to cancel",
    ];
    expect(detectQuestionFromScreen(gate)).toBeNull();
  });

  it("a checkbox toggle does not change the question content key", () => {
    // questionContentKey is question text + option labels. While the labels
    // carried "[ ]" / "[✔]", ticking a box on screen — even at the host
    // keyboard, with no byte from us — read as different content and minted a
    // fresh promptId. Stripping the marker is what makes the repaint a no-op.
    const before = detectQuestionFromScreen(MULTI_SELECT_SCREEN);
    const after = detectQuestionFromScreen(MULTI_SELECT_SCREEN_TOGGLED);
    expect(before).not.toBeNull();
    expect(after).not.toBeNull();
    expect(questionContentKey(after?.questions ?? [])).toBe(
      questionContentKey(before?.questions ?? []),
    );
  });
});

describe("isLossyViewOf (#730)", () => {
  const q = (question: string, labels: string[] = ["a", "b"]) => ({
    question,
    header: "H",
    multiSelect: false,
    options: labels.map((label) => ({ label, description: "" })),
  });
  const form = [q("Which language?"), q("Which runtime?")];

  it("is true for one tab of the form, whatever options the scrape read", () => {
    expect(isLossyViewOf([q("Which runtime?", ["x", "Type something"])], form)).toBe(true);
  });

  it("ignores wrapping whitespace in the question text", () => {
    expect(isLossyViewOf([q("  Which   language?\n")], form)).toBe(true);
  });

  it("is false when any scraped question is not in the form", () => {
    expect(isLossyViewOf([q("Which runtime?"), q("Deploy where?")], form)).toBe(false);
  });

  it("is false for an empty scrape, which says nothing about any form", () => {
    expect(isLossyViewOf([], form)).toBe(false);
  });
});

// A multi-sentence question wraps over two rows; the "?" sits mid-text and the
// last row ends in "." — observed on a live session (152e53ba), where the
// "?"-suffix test returned null and the session sat in `running` with no card.
const WRAPPED_MID_QUESTION_MENU = [
  "────────────────────────────────────────────────",
  " ☐ Error debounce",
  "Should I add a delay before the server error banner shows? It would be a small change in",
  "`stores/serverFetchStatus.ts`, with tests.",
  "❯ 1. Delay 3s, cancel on success (Recommended)",
  "     recordFailure stays pending for 3s.",
  "  2. Two failures in a row",
  "     The banner shows only after 2 consecutive failures.",
  "  3. Don't change anything",
  "     I only wanted to know whether it exists.",
  "  4. Type something.",
  "────────────────────────────────────────────────",
  "  5. Chat about this",
  "Enter to select · ↑/↓ to navigate · Esc to cancel",
];

describe("a question whose last row does not end in '?'", () => {
  it("is detected when a '?' sits earlier in the wrapped question", () => {
    const detected = detectQuestionFromScreen(WRAPPED_MID_QUESTION_MENU);
    expect(detected?.questions[0].question).toBe(
      "Should I add a delay before the server error banner shows? It would be a small change in `stores/serverFetchStatus.ts`, with tests.",
    );
    expect(detected?.questions[0].options).toHaveLength(5);
  });
});

describe("isQuestionMenuOnScreen", () => {
  it("is true for a real menu", () => {
    expect(isQuestionMenuOnScreen(WRAPPED_MID_QUESTION_MENU)).toBe(true);
    expect(isQuestionMenuOnScreen(MENU)).toBe(true);
  });

  it("is false when prose merely quotes the footer phrase", () => {
    expect(
      isQuestionMenuOnScreen([
        "The `Enter to select` footer held the turn open.",
        "Enter to select · ↑/↓ to navigate · Esc to cancel is what the TUI paints.",
      ]),
    ).toBe(false);
  });

  it("is false when the quoted footer sits mid-row under a numbered list", () => {
    expect(
      isQuestionMenuOnScreen([
        "  1. first finding",
        "  2. second finding",
        "Both come from the `Enter to select` footer test.",
      ]),
    ).toBe(false);
  });

  it("is false for a footer line with no option rows above it", () => {
    expect(isQuestionMenuOnScreen(["some output", "Enter to select · Esc to cancel"])).toBe(false);
  });
});

// A question whose body runs for paragraphs: the "?" is in the first line, 16 rows
// above the options, behind blank `│` rows. Captured from a live session that showed
// no card and stayed `running` while Claude waited on it.
const LONG_BODY_MENU = [
  "────────────────────────────────────────────────────────────────────────────",
  " ☐ Commit ",
  "",
  "│ The change is staged (25 files). Commit it on ",
  "│ feat/review-verify-reply with the message below? Nothing is pushed or merged either way.",
  "│",
  "│ feat(pr-reviewer): verify by default and check the PR description against its Port task",
  "│",
  "│ Body: the review now runs a pr-verifier child per Port PR without asking, and its scenarios start without an approval ",
  "│ gate.",
  "│ Before verifying, a new task-check phase reads the Port task and compares its description with the PR description.",
  "│ A mismatch asks continue or stop; continue verifies from the PR description only, stop ends the review.",
  "│",
  "│ Proof: typecheck clean; pr-reviewer 39/39, pr-verifier 39/39; root suite 2396 pass, 2 fail ",
  "│ (functionalities-map, fixed and rerun 8/8); e2e 278/279 (copy-message ",
  "│ fails identically on clean origin/main); reviewer-run specs pass.",
  "",
  "❯ 1. Commit (Recommended)",
  "     Commit the staged diff with this message, locally only.",
  "  2. Change the message",
  "     I will tell you what to change; the diff stays staged.",
  "  3. Don't commit",
  "     Leave everything staged and stop.",
  "  4. Type something.",
  "────────────────────────────────────────────────────────────────────────────",
  "  5. Chat about this",
  "",
  "Enter to select · ↑/↓ to navigate · Esc to cancel",
];

describe("a question with a long multi-paragraph body", () => {
  it("is detected, anchored on the header chip, when the '?' is far above the options", () => {
    const detected = detectQuestionFromScreen(LONG_BODY_MENU);
    expect(detected?.questions[0].options.map((o) => o.label)).toEqual([
      "Commit (Recommended)",
      "Change the message",
      "Don't commit",
      "Type something.",
      "Chat about this",
    ]);
    const q = detected?.questions[0].question ?? "";
    expect(
      q.startsWith("The change is staged (25 files). Commit it on feat/review-verify-reply"),
    ).toBe(true);
    expect(q).toContain("with the message below?");
    expect(q).toContain("reviewer-run specs pass.");
    expect(q).not.toContain("Commit ☐");
  });

  it("stays null with no header chip above the body (a '?' in old output is not a question)", () => {
    const noChip = LONG_BODY_MENU.filter((l) => !l.includes("☐ Commit"));
    expect(detectQuestionFromScreen(noChip)).toBeNull();
  });

  it("stays null when the body under the chip never asks anything", () => {
    const noAsk = LONG_BODY_MENU.map((l) => l.replace(/\?/g, "."));
    expect(detectQuestionFromScreen(noAsk)).toBeNull();
  });
});
