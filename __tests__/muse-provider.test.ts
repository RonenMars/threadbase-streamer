import { providerForCommandLine } from "../src/process-discovery";
import { canonicalizeProviderName, commandNameForProvider } from "../src/providers";
import { capabilitiesFor } from "../src/services/providers/capabilities";
import { providerHealth } from "../src/services/providers/providerHealth";
import { agentLabel } from "../src/services/push/notificationCopy";

describe("Muse provider contract", () => {
  it("uses muse as the wire name, the binary and its own push label", () => {
    expect(canonicalizeProviderName("muse")).toBe("muse");
    expect(commandNameForProvider("muse")).toBe("muse");
    expect(agentLabel("muse")).toBe("Muse Code");
  });

  it("declares explicit ids, native resume, cards and extra directories", () => {
    expect(capabilitiesFor("muse")).toEqual({
      freshSessionId: "explicit",
      resume: "native",
      systemPrompt: "unsupported",
      structuredQuestions: false,
      permissionGates: true,
      liveControl: true,
      multiDirectory: true,
    });
  });

  it("reports a missing CLI, the captured build and a build nobody has captured", async () => {
    expect((await providerHealth("muse", () => null)).available).toBe(false);
    const found = () => "/opt/homebrew/bin/muse";
    const codes = async (version: string) =>
      (await providerHealth("muse", found, async () => version)).warnings.map((w) => w.code);
    expect(await codes("1.5.5")).not.toContain("version_unverified");
    expect(await codes("9.9.9")).toContain("version_unverified");
  });

  // The streamer's own children run this, so listing it would show each session twice.
  it.each(["muse serve", "/opt/homebrew/bin/muse serve"])("does not discover %s", (command) => {
    expect(providerForCommandLine(command)).toBeNull();
  });
});
