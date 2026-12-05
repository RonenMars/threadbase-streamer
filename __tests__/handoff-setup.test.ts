import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runHandoffSetup } from "../cli/handoffSetup";
import { readHandoffConfig } from "../src/handoff/config";

describe("tb-streamer handoff setup", () => {
  let dir: string;
  const prev = process.env.THREADBASE_CONFIG_DIR;
  const out: string[] = [];
  const log = { info: (m: string) => out.push(m), error: (m: string) => out.push(m) };
  const tmux = process.execPath;
  beforeEach(() => {
    out.length = 0;
    dir = mkdtempSync(join(tmpdir(), "tb-handoff-setup-"));
    process.env.THREADBASE_CONFIG_DIR = dir;
  });
  afterEach(() => {
    if (prev === undefined) delete process.env.THREADBASE_CONFIG_DIR;
    else process.env.THREADBASE_CONFIG_DIR = prev;
    rmSync(dir, { recursive: true, force: true });
  });
  const run = (answer: string, over: object = {}) =>
    runHandoffSetup({
      log,
      platform: "darwin",
      locate: () => tmux,
      ask: async () => answer,
      // No terminal app installed: the menu is 1) tmux only, 2) Disable.
      appExists: () => false,
      ...over,
    });

  it("enables, then disables, with tmux resolved to an absolute path", async () => {
    expect(await run("1")).toBe(0);
    expect(readHandoffConfig("darwin")).toEqual({
      enabled: true,
      tmuxPath: tmux,
      terminal: "none",
    });
    // Enter keeps the current value.
    expect(await run("")).toBe(0);
    expect(readHandoffConfig("darwin")).not.toBeNull();
    expect(await run("2")).toBe(0);
    expect(readHandoffConfig("darwin")).toBeNull();
    // ...in both directions.
    expect(await run("")).toBe(0);
    expect(readHandoffConfig("darwin")).toBeNull();
  });

  it("offers only the terminal apps on disk, and defaults to the current choice", async () => {
    const questions: string[] = [];
    const withApps = (answer: string, apps: string[]) =>
      run(answer, {
        appExists: (p: string) => apps.some((a) => p.includes(a)),
        ask: async (q: string) => {
          questions.push(q);
          return answer;
        },
      });
    // Both apps: 1) Ghostty 2) Terminal 3) tmux only 4) Disable; off by default.
    expect(await withApps("", ["Ghostty", "Terminal"])).toBe(0);
    expect(questions.at(-1)).toBe("Choice [4]: ");
    expect(readHandoffConfig("darwin")).toBeNull();
    expect(out.at(-2)).toMatch(
      /1\) Ghostty\n {2}2\) Terminal\n {2}3\) Don't open a terminal \(tmux only\)\n {2}4\) Disable handoff/,
    );
    expect(await withApps("2", ["Ghostty", "Terminal"])).toBe(0);
    expect(readHandoffConfig("darwin")?.terminal).toBe("terminal");
    expect(await withApps("", ["Ghostty", "Terminal"])).toBe(0);
    expect(questions.at(-1)).toBe("Choice [2]: ");
    expect(readHandoffConfig("darwin")?.terminal).toBe("terminal");
    // Ghostty missing: Terminal moves up to 1.
    expect(await withApps("1", ["Terminal"])).toBe(0);
    expect(questions.at(-1)).toBe("Choice [1]: ");
    expect(readHandoffConfig("darwin")?.terminal).toBe("terminal");
    // The configured app is gone: the default falls back to tmux only.
    expect(await withApps("", [])).toBe(0);
    expect(questions.at(-1)).toBe("Choice [1]: ");
    expect(readHandoffConfig("darwin")).toMatchObject({ enabled: true, terminal: "none" });
    expect(await withApps("3", ["Ghostty", "Terminal"])).toBe(0);
    expect(readHandoffConfig("darwin")).toMatchObject({ enabled: true, terminal: "none" });
    expect(await withApps("4", ["Ghostty", "Terminal"])).toBe(0);
    expect(readHandoffConfig("darwin")).toBeNull();
    expect(await withApps("6", ["Ghostty", "Terminal"])).toBe(1);
  });

  it("refuses off macOS, without tmux, and on an unknown choice", async () => {
    expect(await run("1", { platform: "linux" })).toBe(1);
    expect(await run("1", { locate: () => null })).toBe(1);
    expect(out.join("\n")).toContain("brew install tmux");
    expect(await run("9")).toBe(1);
    expect(readHandoffConfig("darwin")).toBeNull();
  });

  it("without tmux, offers only terminal apps and writes a no-tmux config", async () => {
    const noTmux = (answer: string, apps: string[]) =>
      run(answer, {
        locate: () => null,
        appExists: (p: string) => apps.some((a) => p.includes(a)),
      });
    expect(await noTmux("1", ["Ghostty", "Terminal"])).toBe(0);
    expect(readHandoffConfig("darwin")).toEqual({
      enabled: true,
      tmuxPath: null,
      terminal: "ghostty",
    });
    expect(out.join("\n")).toMatch(/1\) Ghostty\n {2}2\) Terminal\n {2}3\) Disable handoff/);
    expect(out.join("\n")).not.toContain("tmux only");
    expect(await noTmux("3", ["Ghostty", "Terminal"])).toBe(0);
    expect(readHandoffConfig("darwin")).toBeNull();
    // No tmux and no terminal app: nothing can run the agent.
    expect(await noTmux("1", [])).toBe(1);
  });

  it("offers the new terminal apps in table order", async () => {
    expect(
      await run("3", { appExists: (p: string) => /Alacritty|kitty|WezTerm|Rio/.test(p) }),
    ).toBe(0);
    expect(out.join("\n")).toMatch(
      /1\) Alacritty\n {2}2\) kitty\n {2}3\) WezTerm\n {2}4\) Rio\n {2}5\) Don't open a terminal/,
    );
    expect(readHandoffConfig("darwin")?.terminal).toBe("wezterm");
  });

  it("explains why a terminal is not listed, then asks again without changing anything", async () => {
    const answers = ["5", "1"];
    const questions: string[] = [];
    const ask = async (q: string) => {
      questions.push(q);
      return answers.shift() ?? "";
    };
    const apps = (p: string) => /Ghostty|Terminal/.test(p);
    expect(await run("", { ask, appExists: apps })).toBe(0);
    // 1) Ghostty 2) Terminal 3) tmux only 4) Disable 5) the explanation.
    expect(out.join("\n")).toContain("5) Why isn't my terminal listed?");
    expect(questions).toHaveLength(2);
    const note = out.find((m) => m.startsWith("Why isn't my terminal listed?")) ?? "";
    for (const name of ["iTerm2", "Warp", "Hyper", "Tabby", "/Applications"]) {
      expect(note).toContain(name);
    }
    expect(note).toContain("tmux-only option");
    expect(note).toContain("tmux attach -t threadbase");
    expect(readHandoffConfig("darwin")?.terminal).toBe("ghostty");
    // Without tmux there is no tmux-only option to point at: it says to install tmux.
    out.length = 0;
    answers.push("4", "1");
    expect(await run("", { ask, appExists: apps, locate: () => null })).toBe(0);
    const noTmuxNote = out.find((m) => m.startsWith("Why isn't")) ?? "";
    expect(noTmuxNote).toContain("brew install tmux");
    expect(noTmuxNote).not.toContain("tmux-only option");
  });

  it("on Windows offers Windows Terminal and the console, never tmux", async () => {
    const win = (answer: string, found: string[]) =>
      run(answer, {
        platform: "win32",
        // A tmux on PATH must be ignored: Windows has no tmux handoff.
        locate: (e: string) => (e === "tmux" || found.includes(e) ? "C:\\x" : null),
      });
    expect(await win("2", ["wt.exe", "cmd.exe"])).toBe(0);
    expect(readHandoffConfig("win32")).toEqual({
      enabled: true,
      tmuxPath: null,
      terminal: "console",
    });
    expect(out.join("\n")).toMatch(
      /1\) Windows Terminal\n {2}2\) Console window\n {2}3\) Disable handoff/,
    );
    expect(out.join("\n")).not.toContain("tmux only");
    expect(await win("1", ["cmd.exe"])).toBe(0);
    expect(readHandoffConfig("win32")?.terminal).toBe("console");
    expect(await win("1", [])).toBe(1);
  });
});
