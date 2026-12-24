import { describe, expect, it } from "vitest";
import {
  CODEX_ASYNC_QUESTION_ACCEPT,
  codexAsyncAnswerText,
  detectCodexUserInputQuestion,
  isCodexUserChatLine,
  parseCodexAsyncQuestions,
  reshapeCodexConversationMessage,
} from "../src/services/questions/detectCodexUserInput";

const SCREENSHOT_ARGS = {
  questions: [
    {
      title:
        "The staged diff and commit message changed when I added swatches. Your AGENTS.md requires approval of the revised version. Should I commit and push these 11 files to PR #78?",
      options: [
        "Approve and push (Recommended) — sign the reviewed commit and update PR #78 for CI. Leave it unmerged.",
        "Keep staged — preserve the Hebrew interview and swatches locally without changing PR #78.",
      ],
    },
  ],
};

function callLine(args: unknown, callId = "call_cb6259c603464d769ce1ede614e9846c"): string {
  return JSON.stringify({
    type: "response_item",
    payload: {
      type: "function_call",
      name: "request_user_input_async",
      arguments: JSON.stringify(args),
      call_id: callId,
    },
  });
}

describe("parseCodexAsyncQuestions", () => {
  it("maps the screenshot title-and-string-options shape", () => {
    const questions = parseCodexAsyncQuestions(SCREENSHOT_ARGS);
    expect(questions).toHaveLength(1);
    expect(questions?.[0].question).toBe(SCREENSHOT_ARGS.questions[0].title);
    expect(questions?.[0].header).toBe("");
    expect(questions?.[0].options.map((o) => o.label)).toEqual(
      SCREENSHOT_ARGS.questions[0].options,
    );
  });

  it("uses question as the body and title as the header when both differ", () => {
    const questions = parseCodexAsyncQuestions({
      questions: [
        {
          title: "Approve commit",
          question: "May I commit the staged diff?",
          options: ["Yes", "No"],
        },
      ],
    });
    expect(questions?.[0]).toMatchObject({
      header: "Approve commit",
      question: "May I commit the staged diff?",
    });
  });

  it("keeps every question of a multi-question call", () => {
    const questions = parseCodexAsyncQuestions({
      questions: [
        { title: "First?", options: ["A", "B"] },
        { title: "Second?", options: ["C", "D"] },
      ],
    });
    expect(questions?.map((q) => q.question)).toEqual(["First?", "Second?"]);
  });
});

describe("detectCodexUserInputQuestion", () => {
  it("reads call_id and questions from a rollout function_call", () => {
    const detected = detectCodexUserInputQuestion(callLine(SCREENSHOT_ARGS));
    expect(detected?.toolUseId).toBe("call_cb6259c603464d769ce1ede614e9846c");
    expect(detected?.codexAsync).toBe(true);
    expect(detected?.questions[0].options).toHaveLength(2);
  });

  it("returns null for an unrelated function_call", () => {
    expect(
      detectCodexUserInputQuestion(
        JSON.stringify({
          type: "response_item",
          payload: { type: "function_call", name: "exec_command", arguments: "{}", call_id: "c" },
        }),
      ),
    ).toBeNull();
  });
});

describe("isCodexUserChatLine", () => {
  it("treats a user message as an answer and ignores the accept output", () => {
    expect(
      isCodexUserChatLine(
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "approved" }],
          },
        }),
      ),
    ).toBe(true);
    expect(
      isCodexUserChatLine(
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "call_cb6259c603464d769ce1ede614e9846c",
            output: CODEX_ASYNC_QUESTION_ACCEPT,
          },
        }),
      ),
    ).toBe(false);
  });
});

describe("reshapeCodexConversationMessage", () => {
  it("rewrites the tool_use into AskUserQuestion so mobile can summarise it", () => {
    const reshaped = reshapeCodexConversationMessage({
      role: "assistant",
      text: "",
      timestamp: "2026-12-23T05:30:27.945Z",
      metadata: {
        toolUses: ["request_user_input_async"],
        toolUseBlocks: [
          {
            id: "call_1",
            name: "request_user_input_async",
            input: SCREENSHOT_ARGS,
          },
        ],
      },
    });
    expect(reshaped?.metadata?.toolUseBlocks?.[0]).toMatchObject({
      name: "AskUserQuestion",
      input: {
        questions: [
          {
            question: SCREENSHOT_ARGS.questions[0].title,
            options: SCREENSHOT_ARGS.questions[0].options.map((label) => ({
              label,
              description: "",
            })),
          },
        ],
      },
    });
  });

  it("drops the immediate accept result so it is not folded in as the answer", () => {
    expect(
      reshapeCodexConversationMessage({
        role: "user",
        text: "",
        timestamp: "2026-12-23T05:30:27.977Z",
        isToolResult: true,
        metadata: {
          toolResults: [
            {
              toolUseId: "call_1",
              type: "generic",
              content: { output: CODEX_ASYNC_QUESTION_ACCEPT },
            },
          ],
        },
      }),
    ).toBeNull();
  });
});

describe("codexAsyncAnswerText", () => {
  const questions = parseCodexAsyncQuestions(SCREENSHOT_ARGS);
  if (!questions) throw new Error("screenshot fixture must parse");

  it("submits the chosen label", () => {
    expect(
      codexAsyncAnswerText(questions, {
        [questions[0].question]: questions[0].options[0].label,
      }),
    ).toBe(SCREENSHOT_ARGS.questions[0].options[0]);
  });

  it("returns null when a question is unanswered", () => {
    expect(codexAsyncAnswerText(questions, {})).toBeNull();
  });
});
