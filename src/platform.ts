import { execFileSync } from "child_process";
import { accessSync, constants, existsSync, lstatSync, readFileSync, statSync } from "fs";
import { homedir, platform } from "os";
import { delimiter, join } from "path";
import { loadProviderExecutable, ProviderExecutableError } from "./config/provider-executables";
import {
  CLAUDE_CODE_PROVIDER,
  CODEX_CLI_PROVIDER,
  COPILOT_PROVIDER,
  CURSOR_PROVIDER,
  canonicalizeProviderName,
  GROK_BUILD_PROVIDER,
  MUSE_PROVIDER,
  type ProviderName,
} from "./providers";

export const isWindows = platform() === "win32";

/**
 * macOS keeps lsof in /usr/sbin, which a launchd job's explicit PATH omits, so
 * a bare "lsof" failed with ENOENT there and discovery dropped every process.
 */
export function pickLsofBin(exists: (path: string) => boolean): string {
  return exists("/usr/sbin/lsof") ? "/usr/sbin/lsof" : "lsof";
}

export const LSOF_BIN = pickLsofBin(existsSync);

// where.exe matches any file literally named after the query, including
// extension-less POSIX shim scripts that npm installs alongside <name>.cmd /
// <name>.ps1 for git-bash/WSL. Windows CreateProcess can't execute those
// (they have no PE header), so picking where.exe's first line unconditionally
// risks handing node-pty a script instead of a binary — surfacing as
// "Cannot create process, error code: 193". Restrict matches to extensions
// CreateProcess can actually launch.
const WINDOWS_EXECUTABLE_EXTENSIONS = new Set([".exe", ".cmd", ".bat"]);

function isWindowsExecutablePath(path: string): boolean {
  const dot = path.lastIndexOf(".");
  if (dot < 0) return false;
  return WINDOWS_EXECUTABLE_EXTENSIONS.has(path.slice(dot).toLowerCase());
}

// ─── Claude executable resolution ─────────────────────────────────────────────
// On Windows, Task Scheduler strips PATH to bare system directories, so
// `claude` alone will not resolve. We try where.exe first, then fall back to
// well-known install locations before giving up and returning the bare name.
//
// On macOS, launchd inherits PATH=/usr/bin:/bin:/usr/sbin:/sbin by default,
// which excludes both Homebrew prefixes. Without an explicit fallback,
// node-pty's execvp("claude", …) fails with ENOENT and every session
// dies in milliseconds — see docs/troubleshooting.md. The plist's
// EnvironmentVariables block is the primary fix; this is defense in depth.

let _claudeExe: string | undefined;

// Resolution is memoized for the process lifetime (see below), so a bad
// resolution otherwise stays bad until restart. Call this after a spawn
// using the cached path fails, so the next attempt re-resolves instead of
// repeating the same broken path on every retry/resume.
export function clearClaudeExeCache(): void {
  _claudeExe = undefined;
}

export function resolveClaudeExe(): string {
  if (_claudeExe !== undefined) return _claudeExe;
  const override = resolveProviderExecutableOverride(CLAUDE_CODE_PROVIDER);
  if (override !== undefined) {
    _claudeExe = override;
    return _claudeExe;
  }

  if (isWindows) {
    try {
      const found = execFileSync("where.exe", ["claude"], {
        encoding: "utf-8",
        windowsHide: true,
        timeout: 3000,
      })
        .trim()
        .split("\n")
        .map((line) => line.trim())
        .find(isWindowsExecutablePath);
      if (found) {
        _claudeExe = found;
        return _claudeExe;
      }
    } catch {}

    const candidates = [
      join(homedir(), ".local", "bin", "claude.exe"),
      join(
        process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"),
        "Microsoft",
        "WindowsApps",
        "claude.exe",
      ),
    ];
    for (const p of candidates) {
      if (existsSync(p)) {
        _claudeExe = p;
        return _claudeExe;
      }
    }
  } else {
    try {
      const found = execFileSync("/usr/bin/which", ["claude"], {
        encoding: "utf-8",
        timeout: 3000,
      })
        .trim()
        .split("\n")[0]
        .trim();
      if (found && existsSync(found)) {
        _claudeExe = found;
        return _claudeExe;
      }
    } catch {}

    const candidates = [
      "/opt/homebrew/bin/claude",
      "/usr/local/bin/claude",
      join(homedir(), ".local", "bin", "claude"),
    ];
    for (const p of candidates) {
      if (existsSync(p)) {
        _claudeExe = p;
        return _claudeExe;
      }
    }
  }

  _claudeExe = "claude";
  return _claudeExe;
}

// ─── Codex executable resolution ──────────────────────────────────────────────
// Mirrors resolveClaudeExe() exactly, swapped for the `codex` binary. Same
// rationale: launchd/Task Scheduler strip PATH down to system directories, so
// an explicit which/where.exe + well-known-path fallback is needed.

let _codexExe: string | undefined;

// Mirrors clearClaudeExeCache() above — same memoize-then-invalidate-on-
// spawn-failure rationale, swapped for the `codex` binary.
export function clearCodexExeCache(): void {
  _codexExe = undefined;
}

export function resolveCodexExe(): string {
  if (_codexExe !== undefined) return _codexExe;
  const override = resolveProviderExecutableOverride(CODEX_CLI_PROVIDER);
  if (override !== undefined) {
    _codexExe = override;
    return _codexExe;
  }

  if (isWindows) {
    try {
      const found = execFileSync("where.exe", ["codex"], {
        encoding: "utf-8",
        windowsHide: true,
        timeout: 3000,
      })
        .trim()
        .split("\n")
        .map((line) => line.trim())
        .find(isWindowsExecutablePath);
      if (found) {
        _codexExe = found;
        return _codexExe;
      }
    } catch {}

    const candidates = [
      join(homedir(), ".local", "bin", "codex.exe"),
      join(
        process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"),
        "Microsoft",
        "WindowsApps",
        "codex.exe",
      ),
    ];
    for (const p of candidates) {
      if (existsSync(p)) {
        _codexExe = p;
        return _codexExe;
      }
    }
  } else {
    try {
      const found = execFileSync("/usr/bin/which", ["codex"], {
        encoding: "utf-8",
        timeout: 3000,
      })
        .trim()
        .split("\n")[0]
        .trim();
      if (found && existsSync(found)) {
        _codexExe = found;
        return _codexExe;
      }
    } catch {}

    const candidates = [
      "/opt/homebrew/bin/codex",
      "/usr/local/bin/codex",
      join(homedir(), ".local", "bin", "codex"),
    ];
    for (const p of candidates) {
      if (existsSync(p)) {
        _codexExe = p;
        return _codexExe;
      }
    }
  }

  _codexExe = "codex";
  return _codexExe;
}

// ─── Cursor executable resolution ─────────────────────────────────────────────
// Cursor installs `cursor-agent` and, on some installs, `agent`. Grok's
// Homebrew cask also links `agent` at the Grok binary, so the provider-specific
// name is tried first. Same launchd/Task Scheduler PATH problem as the other
// two resolvers.

let _cursorExe: string | undefined;

export function clearCursorExeCache(): void {
  _cursorExe = undefined;
}

function resolveNamedAgentCommand(command: string): string | null {
  if (isWindows) {
    try {
      const found = execFileSync("where.exe", [command], {
        encoding: "utf-8",
        windowsHide: true,
        timeout: 3000,
      })
        .trim()
        .split("\n")
        .map((line) => line.trim())
        .find(isWindowsExecutablePath);
      if (found) return found;
    } catch {}

    const candidates = [
      join(homedir(), ".local", "bin", `${command}.exe`),
      join(
        process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"),
        "Microsoft",
        "WindowsApps",
        `${command}.exe`,
      ),
    ];
    for (const p of candidates) {
      if (existsSync(p)) return p;
    }
    return null;
  }

  try {
    const found = execFileSync("/usr/bin/which", [command], {
      encoding: "utf-8",
      timeout: 3000,
    })
      .trim()
      .split("\n")[0]
      .trim();
    if (found && existsSync(found)) return found;
  } catch {}

  const candidates = [
    `/opt/homebrew/bin/${command}`,
    `/usr/local/bin/${command}`,
    join(homedir(), ".local", "bin", command),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

export function resolveCursorExe(): string {
  if (_cursorExe !== undefined) return _cursorExe;
  const override = resolveProviderExecutableOverride(CURSOR_PROVIDER);
  if (override !== undefined) {
    _cursorExe = override;
    return _cursorExe;
  }

  // Prefer the provider-specific name: Grok also installs an `agent` alias.
  const found = resolveNamedAgentCommand("cursor-agent") ?? resolveNamedAgentCommand("agent");
  _cursorExe = found ?? "agent";
  return _cursorExe;
}

let _copilotExe: string | undefined;

export function clearCopilotExeCache(): void {
  _copilotExe = undefined;
}

export function resolveCopilotExe(): string {
  if (_copilotExe !== undefined) return _copilotExe;
  const override = resolveProviderExecutableOverride(COPILOT_PROVIDER);
  if (override !== undefined) {
    _copilotExe = override;
    return _copilotExe;
  }
  _copilotExe = resolveNamedAgentCommand("copilot") ?? "copilot";
  return _copilotExe;
}

let _museExe: string | undefined;

export function clearMuseExeCache(): void {
  _museExe = undefined;
}

export function resolveMuseExe(): string {
  _museExe ??=
    resolveProviderExecutableOverride(MUSE_PROVIDER) ?? resolveNamedAgentCommand("muse") ?? "muse";
  return _museExe;
}

// ─── Grok Build executable resolution ────────────────────────────────────────
// `grok` on PATH is often @vibe-kit/grok-cli (a Node script), not Grok Build.
// Homebrew / ~/.local / ~/.grok/bin/agent-host are native agent-host binaries.
// Cursor keeps `cursor-agent`/`agent`; this resolver never returns those.

let _grokBuildExe: string | undefined;

export function clearGrokBuildExeCache(): void {
  _grokBuildExe = undefined;
}

/** True when `path` is the Grok Build native CLI, not vibe-kit's Node `grok`. */
export function isGrokBuildCliPath(path: string): boolean {
  const normalized = path.replace(/\\/g, "/").toLowerCase();
  if (normalized.includes("@vibe-kit/grok-cli") || normalized.includes("/grok-cli/dist/")) {
    return false;
  }
  try {
    const head = readFileSync(path, { encoding: "utf8" }).slice(0, 80);
    if (head.startsWith("#!") && /\bnode\b/i.test(head)) return false;
  } catch {
    // Unreadable is not evidence of vibe-kit; callers still stat-check.
  }
  return true;
}

export function resolveGrokBuildExe(): string {
  if (_grokBuildExe !== undefined) return _grokBuildExe;
  const override = resolveProviderExecutableOverride(GROK_BUILD_PROVIDER);
  if (override !== undefined) {
    _grokBuildExe = override;
    return _grokBuildExe;
  }

  const preferred = [
    `/opt/homebrew/bin/grok`,
    `/usr/local/bin/grok`,
    join(homedir(), ".local", "bin", "grok"),
    join(homedir(), ".grok", "bin", "agent-host"),
  ];
  for (const p of preferred) {
    if (existsSync(p) && isGrokBuildCliPath(p)) {
      _grokBuildExe = p;
      return _grokBuildExe;
    }
  }

  const fromPath = resolveNamedAgentCommand("grok");
  if (fromPath && isGrokBuildCliPath(fromPath)) {
    _grokBuildExe = fromPath;
    return _grokBuildExe;
  }

  _grokBuildExe = "grok";
  return _grokBuildExe;
}

// ─── Is the provider actually installed? ──────────────────────────────────────
// Without an override, each resolver exhausts its lookups and then returns
// the bare command name, which is handed to execvp/CreateProcess to try its own
// luck against PATH. That fallback is load-bearing — a box whose /usr/bin/which
// is absent (slim containers) resolves nothing here yet spawns perfectly well —
// so "resolution returned a bare name" is NOT evidence the CLI is missing, and
// must not be used to answer "is this provider installed?".
//
// The consequence of having no answer at all: a missing CLI spawns "fine" on
// POSIX (execvp fails inside the forked child), the session exits ~12ms later
// with code 1 and no output, and every caller reports something other than the
// one fact that matters. Both provider-availability endpoints were gated on a
// throw that cannot happen, so they reported a CLI that is not on the machine
// as installed.

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch (err) {
    // A Windows app execution alias (`wt.exe` under WindowsApps) is a reparse point that stat
    // refuses with EACCES while lstat still sees the file (real Windows run, 2026-12-05).
    if (isWindows && (err as NodeJS.ErrnoException).code === "EACCES") {
      try {
        return !lstatSync(path).isDirectory();
      } catch {
        return false;
      }
    }
    return false;
  }
}

function resolveProviderExecutableOverride(provider: ProviderName): string | undefined {
  const exe = loadProviderExecutable(provider);
  if (exe === undefined) return undefined;
  if ((isWindows && !isWindowsExecutablePath(exe)) || !isExecutableFile(exe)) {
    throw new ProviderExecutableError(
      provider,
      "the configured file is missing or not executable.",
    );
  }
  return exe;
}

/**
 * Where `exe` — a resolver's output — actually lives, or null if nowhere.
 *
 * A value carrying a path separator is checked directly; a bare command name is
 * searched along PATH exactly the way execvp will search it. node-pty inherits
 * the streamer's own environment (`buildSpawnEnv`), so the PATH walked here is
 * the PATH the spawned child gets — which is what makes this predictive of the
 * spawn rather than merely correlated with it.
 */
export function locateExecutable(exe: string): string | null {
  if (/[\\/]/.test(exe)) return isExecutableFile(exe) ? exe : null;

  // Windows resolves a bare name through an extension list, and tries the name
  // as written first — `node.exe` must not be searched for as `node.exe.exe`.
  // The literal is only tried when it already carries an extension CreateProcess
  // can launch, which is the same filter the where.exe lookup above applies:
  // an extension-less shim sitting on PATH is not a launchable command, however
  // executable its permissions look.
  const names = isWindows
    ? [
        ...(isWindowsExecutablePath(exe) ? [exe] : []),
        ...[...WINDOWS_EXECUTABLE_EXTENSIONS].map((ext) => `${exe}${ext}`),
      ]
    : [exe];
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

/** Where this provider's CLI lives on this machine, or null if it is absent. */
export function locateProviderExe(provider: ProviderName): string | null {
  const name = canonicalizeProviderName(provider) ?? provider;
  const resolved =
    name === CODEX_CLI_PROVIDER
      ? resolveCodexExe()
      : name === CURSOR_PROVIDER
        ? resolveCursorExe()
        : name === COPILOT_PROVIDER
          ? resolveCopilotExe()
          : name === GROK_BUILD_PROVIDER
            ? resolveGrokBuildExe()
            : name === MUSE_PROVIDER
              ? resolveMuseExe()
              : resolveClaudeExe();
  const found = locateExecutable(resolved);
  if (found === null) {
    // Resolution is memoized for the process lifetime, so a path that has since
    // been uninstalled would otherwise keep answering "missing" until the next
    // restart — including after the user reinstalls to fix exactly this.
    if (name === CODEX_CLI_PROVIDER) clearCodexExeCache();
    else if (name === CURSOR_PROVIDER) clearCursorExeCache();
    else if (name === COPILOT_PROVIDER) clearCopilotExeCache();
    else if (name === GROK_BUILD_PROVIDER) clearGrokBuildExeCache();
    else if (name === MUSE_PROVIDER) clearMuseExeCache();
    else clearClaudeExeCache();
  }
  return found;
}

// ─── execHidden ────────────────────────────────────────────────────────────────
// Thin wrapper around execFileSync that adds windowsHide: true on Windows so
// spawned child processes (where.exe, tasklist, wmic, pgrep, git …) don't
// flash a console window.

type SyncOptions = Parameters<typeof execFileSync>[2];

export function execHidden(
  file: string,
  args: string[],
  opts?: SyncOptions & { encoding: "utf-8" },
): string {
  return execFileSync(file, args, {
    windowsHide: isWindows,
    ...opts,
  }) as string;
}

// ─── killPty ───────────────────────────────────────────────────────────────────
// node-pty on Windows throws "Signals not supported on windows." for any signal,
// leaving the process running. Without one it closes the ConPTY and kills it.
export function killPty(proc: { kill(signal?: string): void }, signal: NodeJS.Signals): void {
  proc.kill(process.platform === "win32" ? undefined : signal);
}
