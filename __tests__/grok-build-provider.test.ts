import {
  extractConversationId,
  looksLikeCursorProcess,
  looksLikeGrokBuildProcess,
  providerForCommandLine,
} from "../src/process-discovery";
import { canonicalizeProviderName, commandNameForProvider } from "../src/providers";
import { capabilitiesFor } from "../src/services/providers/capabilities";
import { providerHealth } from "../src/services/providers/providerHealth";

describe("Grok Build provider contract", () => {
  it("keeps the grok-build wire name distinct from cursor and cursor-cli", () => {
    expect(canonicalizeProviderName("grok-build")).toBe("grok-build");
    expect(canonicalizeProviderName("cursor")).toBe("cursor");
    expect(canonicalizeProviderName("cursor-cli")).toBe("cursor");
    expect(commandNameForProvider("grok-build")).toBe("grok");
    expect(commandNameForProvider("cursor")).toBe("agent");
  });

  it("declares explicit IDs, native resume, a system-prompt flag and extra directories", () => {
    expect(capabilitiesFor("grok-build")).toEqual({
      freshSessionId: "explicit",
      resume: "native",
      systemPrompt: "flag",
      structuredQuestions: false,
      permissionGates: false,
      liveControl: true,
      multiDirectory: true,
    });
  });

  it("reports a missing CLI as unavailable and an installed build as unverified", async () => {
    expect((await providerHealth("grok-build", () => null)).available).toBe(false);
    const health = await providerHealth(
      "grok-build",
      () => "/opt/homebrew/bin/grok",
      async () => "2.0.25",
    );
    expect(health.available).toBe(true);
    expect(health.warnings.map((w) => w.code)).toContain("version_unverified");
  });
});

describe("Grok Build process discovery", () => {
  it("finds an interactive grok TUI and explicit session ids", () => {
    expect(providerForCommandLine("/opt/homebrew/bin/grok --cwd /tmp/project")).toBe("grok-build");
    expect(extractConversationId("grok --session-id abc-123", "grok-build")).toBe("abc-123");
    expect(extractConversationId("grok --resume native-id", "grok-build")).toBe("native-id");
    expect(looksLikeGrokBuildProcess("grok")).toBe(true);
    expect(
      looksLikeGrokBuildProcess(
        "/opt/homebrew/Caskroom/grok-build/2.0.25/agent-host-2.0.25-macos-aarch64 --cwd /tmp/p",
      ),
    ).toBe(true);
  });

  it("does not steal Cursor agent sessions", () => {
    expect(providerForCommandLine("agent --workspace /tmp/proj")).toBe("cursor");
    expect(looksLikeCursorProcess("agent --resume=abc")).toBe(true);
    expect(looksLikeGrokBuildProcess("agent --resume=abc")).toBe(false);
    expect(looksLikeGrokBuildProcess("cursor-agent")).toBe(false);
  });

  it.each([
    "grok login",
    "grok mcp",
    "grok agent -p hello",
    "grok --help",
    "grok --single hi",
    "grok -p hello",
    "grok dashboard",
    "node /Users/me/node_modules/@vibe-kit/grok-cli/dist/index.js",
  ])("excludes %s", (command) => {
    expect(providerForCommandLine(command)).toBeNull();
  });
});
