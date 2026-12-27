import { readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";
import {
  CLAUDE_CODE_CAPABILITIES,
  CODEX_CLI_CAPABILITIES,
  COPILOT_CAPABILITIES,
  CURSOR_CLI_CAPABILITIES,
  capabilitiesFor,
  GENERIC_TERMINAL_CAPABILITIES,
  GROK_BUILD_CAPABILITIES,
  MUSE_CAPABILITIES,
} from "../src/services/providers/capabilities";

const SRC = join(__dirname, "..", "src");
const read = (p: string) => readFileSync(join(SRC, p), "utf8");

function spawnArgsFrom(file: string): string {
  return read(file)
    .split("\n")
    .filter((l) => {
      const t = l.trim();
      return t.length > 0 && !t.startsWith("//") && !t.startsWith("*") && !t.startsWith("/*");
    })
    .join("\n");
}

/**
 * Codex runner source with comments and blank lines stripped, so assertions
 * about which flags are PASSED aren't satisfied by comments that merely mention
 * a flag while explaining that Codex doesn't have it.
 */
function codexSpawnArgs(): string {
  return spawnArgsFrom("codex-pty-runner.ts");
}

/**
 * Declared capabilities are only useful if they are TRUE. A capability table
 * that drifts from the runner it describes is worse than no table: clients hide
 * or show actions based on it.
 *
 * These tests anchor each declaration to the code that implements it, so a
 * runner change that contradicts the declaration fails here rather than
 * surfacing as a mysteriously missing button in the app.
 */
describe("declared capabilities match runner behaviour", () => {
  describe("claude-code", () => {
    it("declares explicit fresh session ids, and the runner passes --session-id", () => {
      expect(CLAUDE_CODE_CAPABILITIES.freshSessionId).toBe("explicit");
      expect(read("pty-manager.ts")).toContain("--session-id");
    });

    it("declares native resume, and the runner passes --resume", () => {
      expect(CLAUDE_CODE_CAPABILITIES.resume).toBe("native");
      expect(read("pty-manager.ts")).toContain("--resume");
    });

    it("declares a system-prompt flag, and the runner passes --system-prompt", () => {
      expect(CLAUDE_CODE_CAPABILITIES.systemPrompt).toBe("flag");
      expect(read("pty-manager.ts")).toContain("--system-prompt");
    });

    it("declares structured questions, and the detector exists", () => {
      expect(CLAUDE_CODE_CAPABILITIES.structuredQuestions).toBe(true);
      expect(read("services/questions/detectQuestionFromScreen.ts")).toContain("Enter to select");
    });
  });

  describe("codex-cli", () => {
    // Codex has no --session-id equivalent: the CLI creates its own rollout id
    // and the streamer discovers it afterwards by watching the sessions dir.
    //
    // Assert against the argv the runner BUILDS, not the raw file — the flag
    // names appear in comments there explaining their absence, so a substring
    // search over the source would fail for the wrong reason.
    it("declares late-bound session ids, and no spawn passes --session-id", () => {
      expect(CODEX_CLI_CAPABILITIES.freshSessionId).toBe("late-bound");
      expect(codexSpawnArgs()).not.toContain("--session-id");
    });

    it("declares native resume, and the runner spawns `resume`", () => {
      expect(CODEX_CLI_CAPABILITIES.resume).toBe("native");
      expect(codexSpawnArgs()).toContain('"resume"');
    });

    // Codex takes the prompt as the opening positional turn — there is no flag.
    it("declares a positional system prompt, and no spawn passes a prompt flag", () => {
      expect(CODEX_CLI_CAPABILITIES.systemPrompt).toBe("positional");
      expect(codexSpawnArgs()).not.toContain("--system-prompt");
    });

    // We parse Codex's trust/hooks gates, but it has no AskUserQuestion-style
    // structured menu we understand.
    it("declares gates but not structured questions", () => {
      expect(CODEX_CLI_CAPABILITIES.permissionGates).toBe(true);
      expect(CODEX_CLI_CAPABILITIES.structuredQuestions).toBe(false);
      expect(read("codex-pty-runner.ts")).toContain("CODEX_TRUST_GATE_REGEX");
    });
  });

  describe("cursor", () => {
    it("declares late-bound session ids, and startFresh wires transcript binding", () => {
      expect(CURSOR_CLI_CAPABILITIES.freshSessionId).toBe("late-bound");
      expect(spawnArgsFrom("cursor-pty-runner.ts")).not.toContain("--session-id");
      // Late-bound without a watcher is the production 404: mobile deep-links
      // the placeholder while history lives under Cursor's run id.
      expect(read("api/handlers/sessions.handlers.ts")).toContain("watchForCursorTranscript");
      expect(read("session-watchers.ts")).toContain("watchForCursorTranscript");
    });

    it("declares native resume, and the runner passes --resume=", () => {
      expect(CURSOR_CLI_CAPABILITIES.resume).toBe("native");
      expect(spawnArgsFrom("cursor-pty-runner.ts")).toContain("--resume=");
    });

    it("declares a positional system prompt, and no spawn passes a prompt flag", () => {
      expect(CURSOR_CLI_CAPABILITIES.systemPrompt).toBe("positional");
      expect(spawnArgsFrom("cursor-pty-runner.ts")).not.toContain("--system-prompt");
    });

    it("declares live control without gates or structured questions", () => {
      expect(CURSOR_CLI_CAPABILITIES.liveControl).toBe(true);
      expect(CURSOR_CLI_CAPABILITIES.permissionGates).toBe(false);
      expect(CURSOR_CLI_CAPABILITIES.structuredQuestions).toBe(false);
    });
  });

  describe("grok-build", () => {
    it("declares explicit session ids, and the runner passes --session-id", () => {
      expect(GROK_BUILD_CAPABILITIES.freshSessionId).toBe("explicit");
      expect(spawnArgsFrom("grok-build-pty-runner.ts")).toContain("--session-id");
      const handlers = read("api/handlers/sessions.handlers.ts");
      expect(handlers.split("watchForGrokTranscript").length - 1).toBeGreaterThanOrEqual(4);
      expect(read("session-watchers.ts")).toContain("watchForGrokTranscript");
    });

    it("declares native resume, and the runner passes --resume", () => {
      expect(GROK_BUILD_CAPABILITIES.resume).toBe("native");
      expect(spawnArgsFrom("grok-build-pty-runner.ts")).toContain("--resume");
    });

    it("declares a system-prompt flag, and the runner passes --system-prompt", () => {
      expect(GROK_BUILD_CAPABILITIES.systemPrompt).toBe("flag");
      expect(spawnArgsFrom("grok-build-pty-runner.ts")).toContain("--system-prompt");
    });

    it("declares live control without gates or structured questions", () => {
      expect(GROK_BUILD_CAPABILITIES.liveControl).toBe(true);
      expect(GROK_BUILD_CAPABILITIES.permissionGates).toBe(false);
      expect(GROK_BUILD_CAPABILITIES.structuredQuestions).toBe(false);
    });

    it("does not reuse Cursor spawn flags", () => {
      expect(spawnArgsFrom("grok-build-pty-runner.ts")).not.toContain("--workspace");
      expect(spawnArgsFrom("grok-build-pty-runner.ts")).not.toContain("--trust");
      expect(spawnArgsFrom("grok-build-pty-runner.ts")).not.toContain("--always-approve");
    });
  });

  describe("copilot", () => {
    it("declares permission gates, and the runner raises its cards", () => {
      expect(COPILOT_CAPABILITIES.permissionGates).toBe(true);
      expect(spawnArgsFrom("copilot-pty-runner.ts")).toContain("detectCopilotCard");
      expect(spawnArgsFrom("copilot-pty-runner.ts")).toContain("onPermissionChange");
    });

    it("declares no structured questions: ask_user travels as a permission card", () => {
      expect(COPILOT_CAPABILITIES.structuredQuestions).toBe(false);
      expect(spawnArgsFrom("copilot-pty-runner.ts")).not.toContain("onLiveQuestion");
    });
  });

  describe("muse", () => {
    const source = () => spawnArgsFrom("muse-runner.ts");

    it("declares explicit ids and native resume, and the runner opens both", () => {
      expect(MUSE_CAPABILITIES.freshSessionId).toBe("explicit");
      expect(source()).toContain('"session/start"');
      expect(MUSE_CAPABILITIES.resume).toBe("native");
      expect(source()).toContain('"session/resume"');
    });

    it("declares permission gates, and asks Muse for the profile that raises them", () => {
      expect(MUSE_CAPABILITIES.permissionGates).toBe(true);
      expect(source()).toContain('":ask-me"');
      expect(source()).toContain("onPermissionChange");
    });

    it("declares no structured questions: its questions travel as permission cards", () => {
      expect(MUSE_CAPABILITIES.structuredQuestions).toBe(false);
      expect(source()).not.toContain("onLiveQuestion");
    });

    it("declares no system prompt, and sends none", () => {
      expect(MUSE_CAPABILITIES.systemPrompt).toBe("unsupported");
      expect(source()).not.toMatch(/systemPrompt/i);
    });
  });

  // multiDirectory is the gate the start handler and mobile both read, so it
  // must match the runner that actually emits --add-dir.
  describe("multiDirectory", () => {
    it("is declared for Claude and Codex, whose runners pass --add-dir", () => {
      expect(CLAUDE_CODE_CAPABILITIES.multiDirectory).toBe(true);
      expect(read("pty-manager.ts")).toContain("withAdditionalDirs");
      expect(CODEX_CLI_CAPABILITIES.multiDirectory).toBe(true);
      expect(codexSpawnArgs()).toContain('"--add-dir"');
      expect(GROK_BUILD_CAPABILITIES.multiDirectory).toBe(true);
      expect(spawnArgsFrom("grok-build-pty-runner.ts")).toContain("--add-dir");
      expect(MUSE_CAPABILITIES.multiDirectory).toBe(true);
      expect(spawnArgsFrom("muse-runner.ts")).toContain("workspaceRoots");
    });

    it("is not declared for Cursor, Copilot or the generic fallback", () => {
      expect(capabilitiesFor("copilot").multiDirectory).toBe(false);
      expect(spawnArgsFrom("copilot-pty-runner.ts")).not.toContain("--add-dir");
      expect(CURSOR_CLI_CAPABILITIES.multiDirectory).toBe(false);
      expect(spawnArgsFrom("cursor-pty-runner.ts")).not.toContain("--add-dir");
      expect(GENERIC_TERMINAL_CAPABILITIES.multiDirectory).toBe(false);
    });
  });

  describe("generic terminal fallback", () => {
    // The honest state for a provider we do not recognize. Today
    // coerceProviderForRunner silently drives an unknown provider with the
    // Claude runner, which asserts capabilities it has no basis for.
    it("claims no semantic understanding but still allows input", () => {
      expect(GENERIC_TERMINAL_CAPABILITIES.structuredQuestions).toBe(false);
      expect(GENERIC_TERMINAL_CAPABILITIES.permissionGates).toBe(false);
      expect(GENERIC_TERMINAL_CAPABILITIES.resume).toBe("unsupported");
      expect(GENERIC_TERMINAL_CAPABILITIES.liveControl).toBe(true);
    });

    it("is strictly weaker than every real provider's claims", () => {
      for (const real of [
        CLAUDE_CODE_CAPABILITIES,
        CODEX_CLI_CAPABILITIES,
        CURSOR_CLI_CAPABILITIES,
      ]) {
        expect(real.structuredQuestions || !GENERIC_TERMINAL_CAPABILITIES.structuredQuestions).toBe(
          true,
        );
        expect(real.permissionGates || !GENERIC_TERMINAL_CAPABILITIES.permissionGates).toBe(true);
      }
    });
  });

  it("resolves capabilities for every known provider", () => {
    expect(capabilitiesFor("claude-code")).toBe(CLAUDE_CODE_CAPABILITIES);
    expect(capabilitiesFor("codex-cli")).toBe(CODEX_CLI_CAPABILITIES);
    expect(capabilitiesFor("cursor")).toBe(CURSOR_CLI_CAPABILITIES);
  });
});
