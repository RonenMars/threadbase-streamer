// Per-server Claude Code CLI flags: the allowlist registry, validation, and
// argv construction.
//
// The registry is SERVER-owned and shipped to clients (mobile) over
// `GET /api/config/claude-flags`. Mobile must not hardcode its own copy: only
// the streamer knows which `claude` binary is installed locally, so a client-side
// copy drifts the moment the CLI is upgraded — and the failure is silent (the
// phone offers a flag the local CLI rejects, and the PTY dies at spawn with a
// stderr the mobile UI never surfaces).
//
// `id` is deliberately NOT the CLI spelling. It is the stable key used in
// server.yaml and over the wire, so a future CLI rename is a one-line change
// here instead of a config migration.

import { turnHooksSettings } from "./claude-turn-hooks";

/** Claude Code `--permission-mode` values, as accepted by CLI v2.1.x. */
export const PERMISSION_MODES = [
  "acceptEdits",
  "auto",
  "bypassPermissions",
  "manual",
  "dontAsk",
  "plan",
] as const;

export type PermissionMode = (typeof PERMISSION_MODES)[number];

/**
 * The mode every agent spawns with when none is configured. Claude takes it as
 * `--permission-mode`; Codex, Cursor and Copilot turn their own bypass flag on
 * for `bypassPermissions` and pass none for any other mode.
 */
export const DEFAULT_PERMISSION_MODE: PermissionMode = "bypassPermissions";

export function bypassesPermissions(mode: PermissionMode | undefined): boolean {
  return (mode ?? DEFAULT_PERMISSION_MODE) === "bypassPermissions";
}

export function isPermissionMode(value: unknown): value is PermissionMode {
  return typeof value === "string" && (PERMISSION_MODES as readonly string[]).includes(value);
}

// Modes that disable the human-in-the-loop confirmation entirely. Two
// consequences, both load-bearing:
//   1. buildSettingsJson() adds skipDangerousModePermissionPrompt so the
//      blocking "Bypass Permissions mode" boot gate never strands the PTY.
//   2. Clients render an explicit confirmation before enabling one.
export const DANGEROUS_PERMISSION_MODES: readonly PermissionMode[] = [
  "bypassPermissions",
  "dontAsk",
];

export function isDangerousPermissionMode(mode: PermissionMode): boolean {
  return DANGEROUS_PERMISSION_MODES.includes(mode);
}

/**
 * The mode sessions will actually spawn with, for callers that need to know
 * before any spawn happens (the boot warning). Mirrors the precedence
 * `StreamerServer.spawnFlagOverrides()` applies — `claudeFlags.permissionMode`
 * wins over the `--default-permission-mode` fallback — so the two must not
 * drift: a warning that reads the fallback would stay silent while a
 * `claude_flags:` bypass is what actually reaches argv.
 */
export function effectivePermissionMode(
  flags: ClaudeFlagValues | undefined,
  fallback: string | undefined,
): PermissionMode | undefined {
  const candidate = flags?.permissionMode ?? fallback;
  return isPermissionMode(candidate) ? candidate : undefined;
}

/** Claude Code `--effort` levels, as accepted by CLI v2.1.x. */
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

export type EffortLevel = (typeof EFFORT_LEVELS)[number];

export function isEffortLevel(value: unknown): value is EffortLevel {
  return typeof value === "string" && (EFFORT_LEVELS as readonly string[]).includes(value);
}

export type FlagValueType = "boolean" | "string" | "enum" | "list";

/** How risky enabling a flag is. Drives the client's confirmation UX. */
export type FlagRisk = "low" | "elevated" | "dangerous";

export interface FlagDefinition {
  /** Stable config/wire key. Never the CLI spelling. */
  id: string;
  /** The literal CLI token, e.g. "--add-dir". */
  flag: string;
  valueType: FlagValueType;
  /** Allowed values when valueType === "enum". */
  enumValues?: readonly string[];
  /**
   * Baseline risk. `permissionMode` is the exception: it is only dangerous for
   * the values in DANGEROUS_PERMISSION_MODES, so clients must call
   * `flagValueRisk()` rather than reading this field directly.
   */
  risk: FlagRisk;
}

export type ClaudeFlagValue = string | string[] | boolean;
export type ClaudeFlagValues = Record<string, ClaudeFlagValue>;

// v1 allowlist. Every argv form here was verified against Claude Code v2.1.218.
//
// Deliberately excluded:
//   --append-system-prompt  collides with the existing defaultSystemPrompt /
//                           options.systemPrompt path; two writers of the system
//                           prompt is a bug waiting to happen.
//   --allow-dangerously-skip-permissions
//                           a strictly weaker duplicate of
//                           `--permission-mode bypassPermissions`; two paths to
//                           one outcome is worse than one.
//   --bare, --agent         no demonstrated need.
//   --max-budget-usd, --fallback-model
//                           BOTH ARE "(only works with --print)" per `claude
//                           --help`, and this server never passes --print — it
//                           spawns interactive PTY sessions. They were in the v1
//                           allowlist and were silent no-ops there: validated,
//                           persisted to server.yaml, emitted onto argv, and
//                           ignored by the CLI. --max-budget-usd was the worse
//                           of the two, because it was documented as the
//                           runaway-spend bound for bypass mode — a cap that
//                           never existed. Do not re-add either without first
//                           confirming the flag applies without --print.
// All remain reachable through the free-text extra-args escape hatch.
export const CLAUDE_FLAGS: readonly FlagDefinition[] = [
  {
    id: "permissionMode",
    flag: "--permission-mode",
    valueType: "enum",
    enumValues: PERMISSION_MODES,
    risk: "low",
  },
  { id: "addDir", flag: "--add-dir", valueType: "list", risk: "elevated" },
  { id: "allowedTools", flag: "--allowedTools", valueType: "list", risk: "elevated" },
  { id: "disallowedTools", flag: "--disallowedTools", valueType: "list", risk: "low" },
  { id: "model", flag: "--model", valueType: "string", risk: "low" },
  { id: "effort", flag: "--effort", valueType: "enum", enumValues: EFFORT_LEVELS, risk: "low" },
];

// Ids the spawn paths emit as explicit positionals rather than letting
// buildFlagArgs append them — see PTYManager.doStart/startFresh, which always
// pass `--permission-mode`, `--model` and `--effort`. Emitting them here too
// would put a duplicate flag on the command line.
const SPAWN_POSITIONAL_FLAG_IDS = new Set(["permissionMode", "model", "effort"]);

export function findFlag(id: string): FlagDefinition | undefined {
  return CLAUDE_FLAGS.find((f) => f.id === id);
}

/**
 * Effective risk of a specific value. Only `permissionMode` is value-dependent
 * (`acceptEdits` is routine; `bypassPermissions` is not).
 */
export function flagValueRisk(id: string, value: ClaudeFlagValue): FlagRisk {
  const def = findFlag(id);
  if (!def) return "low";
  if (def.id === "permissionMode") {
    return isPermissionMode(value) && isDangerousPermissionMode(value) ? "dangerous" : "low";
  }
  return def.risk;
}

/**
 * Drop everything that isn't a known id carrying a well-typed value.
 *
 * This is a TRUST BOUNDARY, not a convenience: values arrive from a
 * user-editable server.yaml and from HTTP, and they become process argv. Never
 * skip it. Unknown/invalid entries are dropped rather than throwing so one bad
 * key can't prevent the server from booting.
 */
export function validateFlagValues(raw: unknown): ClaudeFlagValues {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: ClaudeFlagValues = {};
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    const def = findFlag(id);
    if (!def) continue;
    switch (def.valueType) {
      case "boolean":
        if (typeof value === "boolean") out[id] = value;
        break;
      case "enum":
        if (typeof value === "string" && def.enumValues?.includes(value)) out[id] = value;
        break;
      case "string":
        if (typeof value === "string" && value.trim().length > 0) out[id] = value.trim();
        break;
      case "list": {
        if (!Array.isArray(value)) break;
        const items = value
          .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
          .map((v) => v.trim());
        if (items.length > 0) out[id] = items;
        break;
      }
    }
  }
  return out;
}

/**
 * Split a free-text extra-args string into argv tokens, honouring single and
 * double quotes so a path with spaces survives. Deliberately not a full shell
 * parser — no variable expansion, no globbing, no escapes beyond the quotes.
 */
export function tokenizeExtraArgs(input: string | undefined): string[] {
  if (!input) return [];
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let started = false;

  for (const ch of input) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started) {
        tokens.push(current);
        current = "";
        started = false;
      }
      continue;
    }
    current += ch;
    started = true;
  }
  if (started) tokens.push(current);
  return tokens;
}

/**
 * Fold a session's own extra directories into the server-wide `addDir` flag,
 * so `buildFlagArgs` emits one `--add-dir` group instead of two (Claude's
 * variadic option would otherwise take the second group as a repeat).
 * Server-wide entries come first; duplicates are dropped.
 */
export function withAdditionalDirs(
  values: ClaudeFlagValues | undefined,
  additionalPaths: readonly string[] | undefined,
): ClaudeFlagValues | undefined {
  if (!additionalPaths?.length) return values;
  const serverWide = Array.isArray(values?.addDir) ? (values.addDir as string[]) : [];
  return { ...values, addDir: [...new Set([...serverWide, ...additionalPaths])] };
}

/**
 * Turn validated flag values + extra args into argv tokens.
 *
 * The SPAWN_POSITIONAL_FLAG_IDS are intentionally NOT emitted here: both PTY
 * spawn paths already pass them as explicit positionals, and emitting them
 * twice would put a duplicate flag on the command line. They flow through
 * `options.permissionMode` / `options.model` / `options.effort` instead, which
 * StreamerServer.spawnFlagOverrides() sources from these same flag values.
 *
 * Extra args land LAST so the escape hatch can override anything the allowlist
 * set.
 */
export function buildFlagArgs(values: ClaudeFlagValues | undefined, extraArgs?: string): string[] {
  const args: string[] = [];
  const safe = validateFlagValues(values ?? {});

  for (const def of CLAUDE_FLAGS) {
    if (SPAWN_POSITIONAL_FLAG_IDS.has(def.id)) continue;
    const value = safe[def.id];
    if (value === undefined) continue;
    if (def.valueType === "boolean") {
      if (value === true) args.push(def.flag);
      continue;
    }
    if (Array.isArray(value)) {
      // Variadic form (`--allowedTools A B`) — verified against v2.1.218.
      args.push(def.flag, ...value);
      continue;
    }
    args.push(def.flag, String(value));
  }

  args.push(...tokenizeExtraArgs(extraArgs));
  return args;
}

/**
 * The model and effort Claude will actually run with, read off the final argv.
 *
 * Claude honours the LAST `--model` / `--effort` it is given, and the free-text
 * extra args land after the spawn's own, so reading the argv (not the options
 * that built it) is the only way to agree with the CLI. Both `--flag value` and
 * `--flag=value` are understood; a flag with no value is ignored; a flag that
 * never appears is `null` — nothing is guessed.
 *
 * ponytail: scans every token, so a value that is itself exactly `--model` (a
 * system prompt, say) would be misread. Add flag-arity tracking if that ever bites.
 */
export function resolveEffectiveModelEffort(args: readonly string[]): {
  model: string | null;
  effort: string | null;
} {
  const found: Record<"--model" | "--effort", string | null> = {
    "--model": null,
    "--effort": null,
  };
  for (let i = 0; i < args.length; i++) {
    for (const flag of ["--model", "--effort"] as const) {
      const token = args[i];
      if (token.startsWith(`${flag}=`)) {
        found[flag] = token.slice(flag.length + 1) || found[flag];
      } else if (token === flag) {
        const next = args[i + 1];
        if (next !== undefined && !next.startsWith("-")) found[flag] = next;
      }
    }
  }
  return { model: found["--model"], effort: found["--effort"] };
}

// The `--settings` JSON every PTY session is spawned with.
//
// `skipDangerousModePermissionPrompt` is the fix for the blocking
// "Bypass Permissions mode" warning menu ("1. No, exit" / "2. Yes, I accept").
// Without it a bypass-mode session stalls on that gate forever and mobile shows
// an empty screen. Probe-verified on Claude Code v2.1.218: with the key set the
// session boots straight to a usable prompt. Only added for the modes that can
// actually trigger the gate, so a normal session's settings blob is unchanged.
// `hooksFile` (flag `claudeTurnHooks`) adds the turn hooks that report into it;
// without it the blob is unchanged.
export function buildSettingsJson(permissionMode: PermissionMode, hooksFile?: string): string {
  const settings: Record<string, unknown> = { spinnerTipsEnabled: false };
  if (isDangerousPermissionMode(permissionMode)) {
    settings.skipDangerousModePermissionPrompt = true;
  }
  if (hooksFile) settings.hooks = turnHooksSettings(hooksFile);
  return JSON.stringify(settings);
}
