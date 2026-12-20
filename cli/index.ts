import "dotenv/config";
import "./load-install-env";
import { stdin } from "node:process";
import { Command } from "commander";
import {
  loadApiKey,
  loadAutoResumeOnBoot,
  loadBrowseRoot,
  loadDefaultPermissionMode,
  loadFeatureFlags,
  loadOrCreateApiKey,
  loadPtyGracePeriodMs,
  loadPublicUrl,
  loadRelayConsent,
  loadRelayPublicKey,
  loadRelayUrl,
  setAutoResumeOnBoot,
  setDefaultPermissionMode,
  setRelayConsent,
  setRelayEnabled,
} from "../src/auth";
import {
  CLAUDE_FLAGS,
  type ClaudeFlagValues,
  EFFORT_LEVELS,
  effectivePermissionMode,
  findFlag,
  isDangerousPermissionMode,
  isEffortLevel,
  isPermissionMode,
  PERMISSION_MODES,
  validateFlagValues,
} from "../src/claude-flags";
import { loadUpdateConfig, UPDATE_CONFIG_PATH } from "../src/config/update-config";
import { appendDevSessionMarker } from "../src/devLog";
import {
  FEATURE_FLAG_IDS,
  type FeatureFlagValues,
  parseFeatureFlagArgs,
  resolveFeatureFlags,
} from "../src/feature-flags";
import { resolveServerUrl } from "../src/lan-url";
import { getLogger } from "../src/logger";
import { decideRelay } from "../src/relay/consent";
import { relaySettings } from "../src/relay/hosted";
import { resolveIdleReapAfterMs, StreamerServer } from "../src/server";
import { checkForUpdate } from "../src/updater/check-update";
import { runInstall } from "../src/updater/install";
import { appendUpdateLog } from "../src/updater/update-log";
import { getBuildInfo, getVersion } from "../src/version";
import { logApiKeyLine } from "./boot-log";
import { applyNoE2ee } from "./no-e2ee";
import { printServerBanner, printUrlBanner } from "./pair-banner";
import { registerProdCommands } from "./prod";
import { registerRelayCommands } from "./relay";

const log = getLogger("cli");

const program = new Command();

program
  .name("threadbase-streamer")
  .description("PTY session management, WebSocket streaming, and REST API server for Claude Code")
  .version(getVersion());

program
  .command("serve")
  .description("Start the streamer server")
  .option("-p, --port <number>", "Port to listen on", "8766")
  .option("--host <address>", "Host/address to bind the server to (default: all interfaces)")
  .option("--api-key <key>", "API key for authentication")
  .option("--local-no-auth", "Skip auth for localhost requests", false)
  .option("-v, --verbose", "Verbose output", false)
  .option(
    "--log-menubar-requests",
    "Also log the menubar app's healthy /healthz polls (its failures are always logged)",
    false,
  )
  .option("--browse-root <path>", "Root directory for file browsing")
  .option(
    "--public-url <url>",
    "Public URL clients should use to reach this server (https:// required, except localhost). Falls back to THREADBASE_PUBLIC_URL env or public_url: in ~/.threadbase/server.yaml.",
  )
  .option(
    "--default-permission-mode <mode>",
    "Claude Code permission mode for spawned sessions: acceptEdits (auto-approve file edits, default) or manual (prompt for everything). Falls back to default_permission_mode: in ~/.threadbase/server.yaml, or a first-run interactive prompt on a human TTY invocation (skip with THREADBASE_SKIP_PERMISSION_MODE_PROMPT=true).",
  )
  .option(
    "--default-model <model>",
    "Claude Code --model for spawned sessions (alias like 'sonnet'/'opus' or a full model name). Default: sonnet.",
  )
  .option(
    "--default-effort <level>",
    "Claude Code --effort for spawned sessions: low, medium, high, xhigh, or max. Default: low.",
  )
  .option(
    "--pty-grace-period-ms <ms>",
    "Ms to keep a PTY alive after the last WebSocket subscriber disconnects before auto-holding it (default 270000, 4.5 min). 0 disables auto-hold entirely (an explicit hold_session still works). Falls back to pty_grace_period_ms: in ~/.threadbase/server.yaml.",
  )
  .option(
    "--claude-flag <id=value>",
    "Allowlisted Claude CLI flag applied to every spawned session, e.g. --claude-flag permissionMode=bypassPermissions. Repeatable; repeat the same id to build a list (--claude-flag addDir=/a --claude-flag addDir=/b). Overrides claude_flags: in ~/.threadbase/server.yaml and makes the value non-persistable.",
    (value: string, previous: string[] = []) => [...previous, value],
  )
  .option(
    "--feature <id=bool>",
    `Enable or disable a server feature flag. Ids are the FEATURE_FLAGS keys (${FEATURE_FLAG_IDS.join(", ")}), e.g. --feature ptyHost=true — not the THREADBASE_FEATURE_* env names. Repeatable. Overridden by the flag's env var; overrides feature_flags: in ~/.threadbase/server.yaml.`,
    (value: string, previous: string[] = []) => [...previous, value],
  )
  .option(
    "--claude-extra-args <args>",
    "Free-text argv appended verbatim to every spawned Claude session, after the allowlisted flags. Unvalidated escape hatch.",
  )
  .option("--no-pair-qr", "Skip the pairing QR on startup")
  .option(
    "--no-e2ee",
    "Disable transport encryption for this run. Sugar for --feature e2ee=false, and a serve option only: there is no server.yaml key and no environment variable for it, so it cannot outlive the command that typed it. THREADBASE_FEATURE_E2EE still wins, because env outranks the CLI in the documented precedence.",
  )
  .option("--replace-prod", "Stop the launchd-supervised prod streamer and bind its port", false)
  .option("--forget", "Clear this repo's remembered dev-vs-prod choice and re-prompt", false)
  .option("--forget-all", "Clear every repo's remembered dev-vs-prod choice", false)
  .option(
    "--prod",
    "Run as if invoked by launchd: skip the dev-takeover prompt and signal handlers",
    false,
  )
  .option(
    "--multi-agent-flow",
    "Run in multi-agent mode (PTY mode unreachable in this process)",
    false,
  )
  .action(async (opts) => {
    // Fail loudly before binding if the better-sqlite3 native binary can't load
    // under this Node — otherwise the cache silently dies and every
    // /api/conversations* request 500s with no obvious cause.
    try {
      const { checkSqliteAbi } = await import("../src/db/check-sqlite-abi");
      checkSqliteAbi();
    } catch (err) {
      log.error(err instanceof Error ? err.message : String(err), undefined, "console");
      process.exit(1);
    }

    if (opts.multiAgentFlow) {
      process.env.MULTI_AGENT_FLOW = "true";
    }
    if (opts.defaultPermissionMode !== undefined && !isPermissionMode(opts.defaultPermissionMode)) {
      log.error(
        `Invalid --default-permission-mode: ${opts.defaultPermissionMode} (expected one of ${PERMISSION_MODES.join(", ")})`,
        undefined,
        "console",
      );
      process.exit(1);
    }
    // Repeatable --claude-flag id=value pairs, validated against the registry.
    // A list-valued flag repeats the id (--claude-flag addDir=/a --claude-flag addDir=/b).
    let claudeFlags: ClaudeFlagValues | undefined;
    if (Array.isArray(opts.claudeFlag) && opts.claudeFlag.length > 0) {
      const raw: Record<string, string | string[] | boolean> = {};
      for (const entry of opts.claudeFlag as string[]) {
        const eq = entry.indexOf("=");
        const id = eq === -1 ? entry : entry.slice(0, eq);
        const value = eq === -1 ? true : entry.slice(eq + 1);
        const def = findFlag(id);
        if (!def) {
          log.error(
            `Invalid --claude-flag id: ${id} (expected one of ${CLAUDE_FLAGS.map((f) => f.id).join(", ")})`,
            undefined,
            "console",
          );
          process.exit(1);
        }
        if (def.valueType === "list") {
          const existing = raw[id];
          raw[id] = Array.isArray(existing) ? [...existing, String(value)] : [String(value)];
        } else {
          raw[id] = value;
        }
      }
      claudeFlags = validateFlagValues(raw);
      // validateFlagValues drops anything that failed its per-type check, so a
      // silently-empty result means the user's input never took effect.
      for (const id of Object.keys(raw)) {
        if (!(id in claudeFlags)) {
          log.error(`Invalid value for --claude-flag ${id}`, undefined, "console");
          process.exit(1);
        }
      }
    }
    // Repeatable --feature id=bool pairs. Strict, unlike the server.yaml path:
    // a CLI typo should stop the boot with a legible message.
    let featureFlags: FeatureFlagValues | undefined;
    if (Array.isArray(opts.feature) && opts.feature.length > 0) {
      const parsed = parseFeatureFlagArgs(opts.feature as string[]);
      if (parsed.errors.length > 0) {
        for (const error of parsed.errors) log.error(`--feature: ${error}`, undefined, "console");
        process.exit(1);
      }
      featureFlags = parsed.values;
    }
    {
      const applied = applyNoE2ee(featureFlags, opts.e2ee);
      if (applied.error) {
        log.error(applied.error, undefined, "console");
        process.exit(1);
      }
      featureFlags = applied.values;
    }

    if (opts.defaultEffort !== undefined && !isEffortLevel(opts.defaultEffort)) {
      log.error(
        `Invalid --default-effort: ${opts.defaultEffort} (expected one of ${EFFORT_LEVELS.join(", ")})`,
        undefined,
        "console",
      );
      process.exit(1);
    }
    // Resolve the auto-hold grace period: --pty-grace-period-ms flag → yaml →
    // undefined (server applies DEFAULT_PTY_GRACE_PERIOD_MS). A non-negative
    // integer is required; 0 is valid and disables auto-hold.
    let ptyGracePeriodMs: number | undefined;
    if (opts.ptyGracePeriodMs !== undefined) {
      const parsed = Number(opts.ptyGracePeriodMs);
      if (!Number.isInteger(parsed) || parsed < 0) {
        log.error(
          `Invalid --pty-grace-period-ms: ${opts.ptyGracePeriodMs} (expected a non-negative integer; 0 disables auto-hold)`,
          undefined,
          "console",
        );
        process.exit(1);
      }
      ptyGracePeriodMs = parsed;
    } else {
      ptyGracePeriodMs = loadPtyGracePeriodMs();
    }
    const requestedPort = Number.parseInt(opts.port, 10);
    const apiKey = opts.apiKey ?? loadOrCreateApiKey();
    const publicUrl = opts.publicUrl ?? loadPublicUrl() ?? null;

    // Detect whether this invocation is "dev mode" (started by a human shell)
    // or "prod mode" (started by launchd). PPID 1 = launchd on macOS.
    const isProdInvocation = opts.prod === true || process.ppid === 1;
    if (!isProdInvocation) appendDevSessionMarker();

    // Cap the supervised logs before anything writes to them. Gated on prod
    // because only there is fd 1 the log file itself, still at offset 0 — an
    // ad-hoc `serve` logs to its terminal, so truncating prod's file would both
    // destroy history and race the live daemon's offset.
    if (isProdInvocation) {
      const { truncateOversizedLogs } = await import("../src/lifecycle/log-cap");
      for (const f of truncateOversizedLogs()) {
        log.info(`truncated oversized log at boot: ${f}`, { path: f, event: "log.truncated" });
      }
    }

    // On macOS, check for conflicting Threadbase streamer agents (Homebrew vs
    // deploy.sh). If a conflict is detected, warn and let the user resolve it
    // — the port-in-use check downstream will still catch EADDRINUSE, but
    // surfacing the root cause upfront is clearer.
    if (process.platform === "darwin") {
      const { detectConflictingAgents, formatConflictMessage } = await import(
        "../src/lifecycle/conflict-check"
      );
      const conflicts = detectConflictingAgents();
      if (conflicts.length > 0) {
        log.warn(formatConflictMessage(conflicts), undefined, "console");
      }
    }

    // First-run interactive prompt for permission mode. Only fires for a human
    // dev invocation (never under --prod/launchd, which must never block on
    // stdin) on a real TTY, when the mode isn't already pinned by --flag or a
    // prior answer persisted to server.yaml, and unless explicitly disabled.
    let resolvedDefaultPermissionMode = opts.defaultPermissionMode;
    if (
      resolvedDefaultPermissionMode === undefined &&
      !isProdInvocation &&
      process.env.THREADBASE_SKIP_PERMISSION_MODE_PROMPT !== "true" &&
      loadDefaultPermissionMode() === undefined &&
      stdin.isTTY
    ) {
      const { interactivePermissionModePrompt } = await import("../src/lifecycle/prompt");
      resolvedDefaultPermissionMode = await interactivePermissionModePrompt();
      setDefaultPermissionMode(resolvedDefaultPermissionMode);
    }

    // Auto-resume on boot (plan Phase 7b). Same three gates as above, and for
    // the same reason: a supervised service must never block on stdin.
    //
    // Persisting BOTH answers is the whole mechanism — `no` writes `false`, so
    // the key is present and this never asks again. Every other path (non-TTY,
    // skipped, declined, prompt failure) resolves to false. There is no
    // sequence of events in which silence turns this on.
    let resolvedAutoResumeOnBoot = loadAutoResumeOnBoot();
    if (
      resolvedAutoResumeOnBoot === undefined &&
      !isProdInvocation &&
      process.env.THREADBASE_SKIP_AUTO_RESUME_PROMPT !== "true" &&
      stdin.isTTY
    ) {
      const { interactiveAutoResumePrompt } = await import("../src/lifecycle/prompt");
      resolvedAutoResumeOnBoot = await interactiveAutoResumePrompt();
      setAutoResumeOnBoot(resolvedAutoResumeOnBoot);
    } else if (resolvedAutoResumeOnBoot === undefined) {
      // A --prod-only machine never sees a TTY, so the key stays absent forever
      // and the operator has no way to learn the setting exists. One line, only
      // when we neither found an answer nor asked for one.
      log.info(
        "auto_resume_on_boot is not set; interrupted sessions will wait for you to resume them.\n" +
          "Set `auto_resume_on_boot: true` in ~/.threadbase/server.yaml to resume them automatically.",
        undefined,
        "console",
      );
    }

    let resolvedPort = requestedPort;

    if (!isProdInvocation) {
      const { resolveDevPlan, detectProdActive, isPortInUse, findFreePort, takeoverProd } =
        await import("../src/lifecycle/dev-takeover");
      const { interactivePrompt } = await import("../src/lifecycle/prompt");
      const { getGitToplevel } = await import("../src/lifecycle/repo");

      const repoToplevel = getGitToplevel(process.cwd());
      const portTaken = await isPortInUse(requestedPort);

      const plan = await resolveDevPlan({
        requestedPort,
        replaceProd: opts.replaceProd === true,
        forget: opts.forget === true,
        forgetAll: opts.forgetAll === true,
        repoToplevel,
        isProdActive: detectProdActive,
        portInUse: () => portTaken,
        prompt: interactivePrompt,
        findFreePort,
      });

      resolvedPort = plan.port;
      if (plan.kind === "replace-prod") {
        takeoverProd({ port: plan.port, repoToplevel });
      }
    }

    // A bypass mode disables the human-in-the-loop confirmation for every
    // session this server spawns, and nothing bounds what one costs. The
    // interactive prompt cannot reach these modes — they arrive only via
    // --default-permission-mode, --claude-flag, or server.yaml, all of which
    // are set once and then forgotten. So say it at every boot, where the
    // person actually running it will see it, not only in the README they read
    // at install time. claudeFlags wins over the default: spawnFlagOverrides()
    // resolves permissionMode from there, so warn on what will really be spawned.
    const spawnMode = effectivePermissionMode(
      claudeFlags,
      resolvedDefaultPermissionMode ?? loadDefaultPermissionMode(),
    );
    if (spawnMode !== undefined && isDangerousPermissionMode(spawnMode)) {
      log.warn(
        `[WARN] permission mode is ${spawnMode} — spawned sessions run without confirmation prompts, ` +
          "so anyone holding the API key can execute arbitrary code on this machine. There is no spend limit.",
        undefined,
        "console",
      );
    }

    // The relay runs only on a recorded yes. See decideRelay.
    const hostedRelay = relaySettings(loadRelayUrl(), loadRelayPublicKey());
    let relay: Partial<typeof hostedRelay> = {};
    if (hostedRelay.relayUrl && hostedRelay.relayPublicKey) {
      const { values, sources } = resolveFeatureFlags({
        cli: featureFlags,
        yaml: loadFeatureFlags(),
      });
      const prompts = await import("../src/lifecycle/prompt");
      const relayOn = await decideRelay({
        enabled: values.relay,
        source: sources.relay,
        endpoint: hostedRelay.relayUrl,
        consent: loadRelayConsent(),
        interactive: stdin.isTTY === true && !isProdInvocation,
        askFirstRun: prompts.interactiveRelayPrompt,
        confirmEnabled: prompts.interactiveRelayConfirm,
        approve: (endpoint) => {
          setRelayEnabled(true);
          setRelayConsent(endpoint);
        },
        decline: () => {
          setRelayEnabled(false);
          setRelayConsent(undefined);
        },
        clearConsent: () => setRelayConsent(undefined),
        warn: (message) => log.warn(message, undefined, "console"),
      });
      if (relayOn) relay = hostedRelay;
    }

    const server = new StreamerServer({
      port: resolvedPort,
      host: opts.host,
      apiKey,
      apiKeySource: opts.apiKey ? "cli" : "config",
      localNoAuth: opts.localNoAuth,
      verbose: opts.verbose,
      logMenubarRequests: opts.logMenubarRequests,
      browseRoot: opts.browseRoot,
      publicUrl: opts.publicUrl,
      defaultPermissionMode: resolvedDefaultPermissionMode,
      autoResumeOnBoot: resolvedAutoResumeOnBoot ?? false,
      defaultModel: opts.defaultModel,
      defaultEffort: opts.defaultEffort,
      ptyGracePeriodMs,
      claudeFlags,
      featureFlags,
      claudeExtraArgs: opts.claudeExtraArgs,
      ...relay,
    });

    await server.listen(resolvedPort);

    {
      const v = getVersion();
      log.info(`Threadbase Streamer v${v}`, {
        version: v,
        build: getBuildInfo(),
        port: resolvedPort,
      });
    }
    log.info(`Listening on http://localhost:${resolvedPort}`, {
      url: `http://localhost:${resolvedPort}`,
    });
    log.info(`WebSocket at ws://localhost:${resolvedPort}/ws`, {
      wsUrl: `ws://localhost:${resolvedPort}/ws`,
    });
    logApiKeyLine(log, apiKey);

    try {
      await printServerBanner({
        port: resolvedPort,
        apiKey,
        publicUrl,
        includeQr: opts.pairQr !== false,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.warn(`(skipped pairing QR: ${message})`, { reason: message });
      log.info(
        printUrlBanner({ url: resolveServerUrl({ publicUrl, port: resolvedPort }) }),
        undefined,
        "console",
      );
    }

    const shutdown = async () => {
      log.info("Shutting down...");
      await server.close({ exiting: true });
      process.exit(0);
    };

    if (isProdInvocation) {
      // Prod mode: simple shutdown handlers (no takeover semantics).
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
      // Belt-and-suspenders for unhandled socket errors that slip past the
      // specific guards in StreamerServer (clientError, server-error, upgrade
      // race). Without this handler, an unhandled 'error' event from any TCP
      // socket terminates the process with a stack trace to stderr; launchd
      // respawns it but the next startup repeats the same warm-up. Logging
      // the error with the cause + exiting 1 ensures launchd respawns
      // cleanly AND we can grep the log for what slipped through.
      process.on("uncaughtException", (err) => {
        log.error(`uncaught: ${err.message}`, {
          error: err.message,
          stack: err.stack,
          event: "process.uncaught",
        });
        process.exit(1);
      });
      process.on("unhandledRejection", (reason) => {
        const msg = reason instanceof Error ? reason.message : String(reason);
        log.error(`unhandled rejection: ${msg}`, {
          error: msg,
          event: "process.unhandled_rejection",
        });
        process.exit(1);
      });
    }
    // Dev mode with takeover already installed its handlers in takeoverProd().
    // Dev mode without takeover (use-port path) — install simple ones too:
    if (!isProdInvocation) {
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
    }
  });

program
  .command("cache")
  .description("Manage the local SQLite conversation cache")
  .addCommand(
    new Command("clear")
      .description("Delete the cache DB so it rebuilds from disk on next startup")
      .option(
        "--cache-dir <path>",
        "Cache directory (default: ~/.threadbase/cache)",
        `${process.env.HOME}/.threadbase/cache`,
      )
      .action((opts) => {
        const { rmSync, existsSync } = require("node:fs");
        const { join } = require("node:path");
        const dbPath = join(opts.cacheDir, "cache.db");
        for (const suffix of ["", "-shm", "-wal"]) {
          const f = dbPath + suffix;
          if (existsSync(f)) {
            rmSync(f);
            log.info(`Deleted ${f}`, { path: f }, "console");
          }
        }
        log.info("Cache cleared. Restart the server to rebuild.", undefined, "console");
        // The scanner keeps its OWN index outside ~/.threadbase, so a user who
        // cleared "the cache" has not cleared that one — and before #879 a cold
        // rescan imported its stale rows straight back into the fresh cache
        // (#876). Nothing the server serves reads that index, so this is a
        // pointer, not an instruction. See docs/troubleshooting.md.
        log.info(
          "Note: the scanner's separate index at ~/.config/threadbase-scanner/index.db is NOT cleared by this command.",
          undefined,
          "console",
        );
      }),
  );

/**
 * Erase the push tokens belonging to devices, from the shell. Tokens sit in
 * runtime.db beside the devices, but carry no foreign key to them (a token can
 * predate device identity), so the cascade the HTTP routes do in application
 * code is repeated here — these commands deliberately bypass the server.
 */
async function dropPushTokensForDevices(
  db: import("better-sqlite3").Database,
  deviceIds: string[],
): Promise<number> {
  const { PushRepository } = await import("../src/db/repositories/push.repository");
  const repo = new PushRepository(db);
  let deleted = 0;
  for (const deviceId of deviceIds) deleted += repo.deleteForDevice(deviceId);
  return deleted;
}

/**
 * Paired-device management from the shell.
 *
 * Talks to runtime.db directly rather than to the HTTP API, so it works with
 * the server stopped — an erasure tool that needs the thing you are erasing
 * from to be running is not much of an erasure tool. Device auth re-reads the
 * row on every request with no cache (see 011/003), so removing one from under
 * a live server takes effect immediately rather than going stale.
 */
program
  .command("devices")
  .description("List, revoke and erase paired devices")
  .addCommand(
    new Command("list")
      .description("Show every paired device, including revoked ones")
      .option("--db <path>", "runtime.db path (default: ~/.threadbase/runtime.db)")
      .action(async (opts) => {
        const { RuntimeStore, resolveRuntimeDbPath } = await import("../src/db/runtime-store");
        const { DevicesRepository } = await import("../src/db/repositories/devices.repository");
        const store = RuntimeStore.open(resolveRuntimeDbPath(opts.db));
        const devices = new DevicesRepository(store.getDatabase()).list();
        store.close();
        if (devices.length === 0) {
          log.info("No paired devices.", undefined, "console");
          return;
        }
        for (const d of devices) {
          const state = d.revokedAt ? "revoked" : d.pending ? "pending" : "active";
          const seen = d.lastSeenAt ? new Date(d.lastSeenAt).toISOString() : "never";
          log.info(
            `${d.deviceId}  ${state.padEnd(7)}  ${d.name ?? "(unnamed)"}  last seen ${seen}  [${d.capabilities.join(", ")}]`,
            undefined,
            "console",
          );
        }
      }),
  )
  .addCommand(
    new Command("revoke")
      .argument("<deviceId>")
      .description("Refuse this device's token, keeping its record for the audit trail")
      .option("--db <path>", "runtime.db path (default: ~/.threadbase/runtime.db)")
      .action(async (deviceId: string, opts) => {
        const { RuntimeStore, resolveRuntimeDbPath } = await import("../src/db/runtime-store");
        const { DevicesRepository } = await import("../src/db/repositories/devices.repository");
        const store = RuntimeStore.open(resolveRuntimeDbPath(opts.db));
        const ok = new DevicesRepository(store.getDatabase()).revoke(deviceId);
        const dropped = ok ? await dropPushTokensForDevices(store.getDatabase(), [deviceId]) : 0;
        if (ok) {
          const { ExternalControlGrantsRepository } = await import(
            "../src/services/external-control/repository"
          );
          new ExternalControlGrantsRepository(store.getDatabase()).revokeForDevice(deviceId);
          const { WorkspacesRepository } = await import("../src/workspaces/repository");
          new WorkspacesRepository(store.getDatabase()).revokeGrantsForDevice(deviceId);
        }
        store.close();
        if (dropped) log.info(`Deleted ${dropped} push token(s).`, undefined, "console");
        log.info(ok ? `Revoked ${deviceId}.` : `No such device: ${deviceId}`, undefined, "console");
        if (!ok) process.exitCode = 1;
      }),
  )
  .addCommand(
    new Command("delete")
      .argument("[deviceId]")
      .description("Erase a device record. With --revoked, erase every revoked device instead")
      .option("--revoked", "Erase all revoked devices rather than one by id")
      .option("--force", "Erase an ACTIVE device (revoking first is the safe order)")
      .option("--db <path>", "runtime.db path (default: ~/.threadbase/runtime.db)")
      .action(async (deviceId: string | undefined, opts) => {
        const { RuntimeStore, resolveRuntimeDbPath } = await import("../src/db/runtime-store");
        const { DevicesRepository } = await import("../src/db/repositories/devices.repository");
        const store = RuntimeStore.open(resolveRuntimeDbPath(opts.db));
        const repo = new DevicesRepository(store.getDatabase());

        if (opts.revoked) {
          // Collect the ids BEFORE the delete: afterwards there is no row left
          // to name, and the push tokens would outlive the device silently.
          const revokedIds = repo
            .list()
            .filter((device) => device.revokedAt != null)
            .map((device) => device.deviceId);
          const n = repo.deleteRevoked();
          const dropped = await dropPushTokensForDevices(store.getDatabase(), revokedIds);
          store.close();
          if (dropped) log.info(`Deleted ${dropped} push token(s).`, undefined, "console");
          log.info(`Erased ${n} revoked device record(s).`, undefined, "console");
          return;
        }
        if (!deviceId) {
          store.close();
          log.error("Pass a device id, or --revoked to erase all revoked devices.");
          process.exitCode = 1;
          return;
        }
        const existing = repo.get(deviceId);
        if (!existing) {
          store.close();
          log.info(`No such device: ${deviceId}`, undefined, "console");
          process.exitCode = 1;
          return;
        }
        // Erasing an active device frees its token_hash without telling the
        // device anything, so it stops being known rather than being refused.
        if (existing.revoked_at == null && !opts.force) {
          store.close();
          log.error(
            `${deviceId} is still active. Run 'devices revoke ${deviceId}' first, or pass --force.`,
          );
          process.exitCode = 1;
          return;
        }
        repo.delete(deviceId);
        const dropped = await dropPushTokensForDevices(store.getDatabase(), [deviceId]);
        store.close();
        if (dropped) log.info(`Deleted ${dropped} push token(s).`, undefined, "console");
        log.info(`Erased ${deviceId}.`, undefined, "console");
      }),
  );

program
  .command("pair")
  .description("Print a pairing QR code (server must already be running)")
  .option("-p, --port <number>", "Port the server is listening on", "8766")
  .option("--dev", "Pair the TbDev QA app (threadbase-dev://) instead of Threadbase", false)
  .action(async (opts) => {
    const port = Number.parseInt(opts.port, 10);
    const apiKey = loadOrCreateApiKey();
    const publicUrl = loadPublicUrl() ?? null;
    await printServerBanner({
      port,
      apiKey,
      publicUrl,
      includeQr: true,
      scheme: opts.dev ? "threadbase-dev" : "threadbase",
    });
  });

program
  .command("codex [path]")
  .description(
    "Start a streamer-managed Codex session in a directory and attach this terminal to it (server must already be running)",
  )
  .option("-p, --port <number>", "Port the server is listening on", "8766")
  .option("--detached", "Start the session and print its id instead of attaching", false)
  .option(
    "--resize",
    "Resize the session to this terminal. A phone watching the same session renders incorrectly while this is on, because installed mobile builds assume the spawn geometry.",
    false,
  )
  .action(async (path: string | undefined, opts) => {
    const { runCodexAttach } = await import("./attach");
    const { createTerminalIO, connectSocket } = await import("./attach-io");
    const { resolve } = await import("node:path");
    const code = await runCodexAttach(
      {
        cwd: resolve(process.cwd(), path ?? "."),
        browseRoot: loadBrowseRoot(),
        port: Number.parseInt(opts.port, 10),
        apiKey: loadOrCreateApiKey(),
        detached: opts.detached,
        resize: opts.resize,
      },
      { fetchFn: fetch, connect: connectSocket, io: createTerminalIO() },
    );
    process.exit(code);
  });

program
  .command("mcp")
  .description(
    "Run the Threadbase MCP server over stdio against the streamer on this machine (read-only)",
  )
  .option(
    "-p, --port <number>",
    "Port the streamer listens on (default: $THREADBASE_PORT, then 8766)",
  )
  .option("--host <address>", "Loopback address the streamer listens on", "127.0.0.1")
  .action(async (opts) => {
    const { resolvePort, runMcp } = await import("./mcp");
    try {
      const port = resolvePort(opts.port, process.env.THREADBASE_PORT);
      await runMcp({ host: opts.host, port, apiKey: loadApiKey() });
    } catch (err) {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    }
  });

program
  .command("identity")
  .description("Print this server's identity fingerprint for out-of-band verification")
  .action(async () => {
    const { runIdentity } = await import("./identity");
    const code = runIdentity({
      log: {
        info: (msg) => log.info(msg, undefined, "console"),
        error: (msg) => log.error(msg, undefined, "console"),
      },
    });
    process.exit(code);
  });

program
  .command("set-key [key]")
  .description("Set the streamer API key in ~/.threadbase/server.yaml")
  .action(async (key: string | undefined) => {
    const { runSetKey } = await import("./setKey");
    const code = await runSetKey(
      { key },
      {
        log: {
          info: (msg) => console.log(msg),
          error: (msg) => console.error(msg),
        },
      },
    );
    process.exit(code);
  });

program
  .command("handoff")
  .description("Configure Hand off to Terminal (move app sessions into tmux)")
  .command("setup")
  .description("Enable or disable Hand off to Terminal; re-run any time to change it")
  .action(async () => {
    const { runHandoffSetup } = await import("./handoffSetup");
    const code = await runHandoffSetup({
      log: {
        info: (msg) => console.log(msg),
        error: (msg) => console.error(msg),
      },
    });
    process.exit(code);
  });

program
  .command("external-control")
  .description("Connect live: let a paired device view an agent's tmux pane (local grants only)")
  .addCommand(
    new Command("setup")
      .description("Enable Connect live on this machine, or turn it off with --disable")
      .option("--disable", "Turn Connect live off", false)
      .option("--socket <path...>", "Also allow this tmux socket (absolute path)")
      .action(async (opts) => {
        const { runExternalControlSetup } = await import("./externalControl");
        const { readTmuxVersion } = await import("../src/tmux/client");
        const code = await runExternalControlSetup(opts, {
          log: { info: (m) => console.log(m), error: (m) => console.error(m) },
          tmuxVersion: readTmuxVersion,
        });
        process.exit(code);
      }),
  )
  .addCommand(
    new Command("grant")
      .description("Let one paired device view one external agent's pane, for a limited time")
      .requiredOption("--session <id>", "Conversation id of the external session")
      .requiredOption("--device <id>", "Paired device id (see: tb-streamer devices list)")
      .option("--ttl <duration>", "How long the grant lasts, at most 24h", "1h")
      .option("-y, --yes", "Skip the confirmation prompt", false)
      .option("--db <path>", "runtime.db path (default: ~/.threadbase/runtime.db)")
      .action(async (opts) => {
        const { runExternalControlGrant } = await import("./externalControl");
        const { readExternalControlConfig } = await import(
          "../src/services/external-control/config"
        );
        const config = readExternalControlConfig();
        if (!config) {
          console.error("Connect live is not set up. Run: tb-streamer external-control setup");
          process.exit(1);
        }
        const { RuntimeStore, resolveRuntimeDbPath } = await import("../src/db/runtime-store");
        const { DevicesRepository } = await import("../src/db/repositories/devices.repository");
        const { ExternalControlGrantsRepository } = await import(
          "../src/services/external-control/repository"
        );
        const { resolveBinding } = await import("../src/services/external-control/resolver");
        const { buildResolverDeps } = await import("../src/services/external-control/service");
        const { createTmuxExec } = await import("../src/tmux/client");
        const { discoverClaudeProcesses } = await import("../src/process-discovery");
        const store = RuntimeStore.open(resolveRuntimeDbPath(opts.db));
        const devices = new DevicesRepository(store.getDatabase());
        const grants = new ExternalControlGrantsRepository(store.getDatabase());
        const code = await runExternalControlGrant(opts, {
          log: { info: (m) => console.log(m), error: (m) => console.error(m) },
          device: (id) => {
            const d = devices.list().find((row) => row.deviceId === id);
            if (!d) return null;
            if (d.revokedAt) return { name: d.name, usable: false, reason: "revoked" };
            if (!d.capabilities.includes("session:control")) {
              return { name: d.name, usable: false, reason: "read-only device" };
            }
            return { name: d.name, usable: true };
          },
          resolve: async (sessionId) => {
            const procs = await discoverClaudeProcesses();
            const proc = procs.find((p) => p.conversationId === sessionId);
            if (!proc) return null;
            const deps = buildResolverDeps(config, createTmuxExec(config.tmuxPath), () =>
              procs.map((p) => p.pid),
            );
            return resolveBinding(proc, sessionId, deps);
          },
          createGrant: (input) => grants.create({ ...input, scopes: ["screen"] }),
        });
        store.close();
        process.exit(code);
      }),
  )
  .addCommand(
    new Command("list")
      .description("Show active Connect live grants")
      .option("--db <path>", "runtime.db path (default: ~/.threadbase/runtime.db)")
      .action(async (opts) => {
        const { RuntimeStore, resolveRuntimeDbPath } = await import("../src/db/runtime-store");
        const { ExternalControlGrantsRepository } = await import(
          "../src/services/external-control/repository"
        );
        const store = RuntimeStore.open(resolveRuntimeDbPath(opts.db));
        const rows = new ExternalControlGrantsRepository(store.getDatabase()).listActive();
        store.close();
        if (rows.length === 0) console.log("No active grants.");
        for (const g of rows) {
          console.log(
            `${g.grantId}  device ${g.deviceId}  session ${g.sessionId}  [${g.scopes.join(", ")}]  expires ${new Date(g.expiresAt).toISOString()}`,
          );
        }
      }),
  )
  .addCommand(
    new Command("revoke")
      .argument("<grantId>")
      .description("End a Connect live grant now; the agent keeps running")
      .option("--db <path>", "runtime.db path (default: ~/.threadbase/runtime.db)")
      .action(async (grantId: string, opts) => {
        const { RuntimeStore, resolveRuntimeDbPath } = await import("../src/db/runtime-store");
        const { ExternalControlGrantsRepository } = await import(
          "../src/services/external-control/repository"
        );
        const store = RuntimeStore.open(resolveRuntimeDbPath(opts.db));
        const ok = new ExternalControlGrantsRepository(store.getDatabase()).revoke(grantId);
        store.close();
        console.log(ok ? `Revoked ${grantId}.` : `No active grant: ${grantId}`);
        if (!ok) process.exitCode = 1;
      }),
  );

program
  .command("workspaces")
  .description("tmux Workspaces: local setup and per-device grants")
  .addCommand(
    new Command("setup")
      .description("Enable tmux Workspaces on this machine, or turn them off with --disable")
      .option("--disable", "Turn tmux Workspaces off (running workspaces are not touched)", false)
      .option("--socket <path>", "Socket for the dedicated tmux server (absolute, short)")
      .action(async (opts) => {
        const { runWorkspacesSetup } = await import("./workspaces");
        const { readTmuxVersion } = await import("../src/tmux/client");
        const { writeWorkspacesConfig } = await import("../src/workspaces/config");
        const code = await runWorkspacesSetup(opts, {
          log: { info: (m) => console.log(m), error: (m) => console.error(m) },
          tmuxVersion: readTmuxVersion,
          write: writeWorkspacesConfig,
        });
        process.exit(code);
      }),
  )
  .addCommand(
    new Command("grant")
      .description("Let one paired device read (or also create) workspaces")
      .requiredOption("--device <id>", "Paired device id (see: tb-streamer devices list)")
      .option("--scope <scopes>", "read, control, or read,control", "read")
      .option("--db <path>", "runtime.db path (default: ~/.threadbase/runtime.db)")
      .action(async (opts) => {
        const { parseScopes } = await import("./workspaces");
        const scopes = parseScopes(opts.scope);
        if (!scopes) {
          console.error("--scope must be read, control, or read,control.");
          process.exit(1);
        }
        const { RuntimeStore, resolveRuntimeDbPath } = await import("../src/db/runtime-store");
        const { DevicesRepository } = await import("../src/db/repositories/devices.repository");
        const { WorkspacesRepository } = await import("../src/workspaces/repository");
        const store = RuntimeStore.open(resolveRuntimeDbPath(opts.db));
        const device = new DevicesRepository(store.getDatabase())
          .list()
          .find((d) => d.deviceId === opts.device);
        let code = 0;
        if (!device) {
          console.error(`No such device: ${opts.device}`);
          code = 1;
        } else if (device.revokedAt) {
          console.error(`Device ${opts.device} is revoked.`);
          code = 1;
        } else if (!device.capabilities.includes("session:control")) {
          console.error(`Device ${opts.device} is read-only and cannot reach /api/workspaces.`);
          code = 1;
        } else {
          const g = new WorkspacesRepository(store.getDatabase()).createGrant(opts.device, scopes);
          console.log(
            `Granted ${g.grantId}: ${device.name ?? "(unnamed)"} (${opts.device}) [${scopes.join(", ")}]. ` +
              `Revoke with: tb-streamer workspaces revoke ${g.grantId}`,
          );
        }
        store.close();
        process.exit(code);
      }),
  )
  .addCommand(
    new Command("list")
      .description("Show workspace grants")
      .option("--db <path>", "runtime.db path (default: ~/.threadbase/runtime.db)")
      .action(async (opts) => {
        const { RuntimeStore, resolveRuntimeDbPath } = await import("../src/db/runtime-store");
        const { WorkspacesRepository } = await import("../src/workspaces/repository");
        const store = RuntimeStore.open(resolveRuntimeDbPath(opts.db));
        const rows = new WorkspacesRepository(store.getDatabase()).listGrants();
        store.close();
        if (rows.length === 0) console.log("No workspace grants.");
        for (const g of rows) {
          console.log(`${g.grantId}  device ${g.deviceId}  [${g.scopes.join(", ")}]`);
        }
      }),
  )
  .addCommand(
    new Command("profile")
      .description("Locally approved launch profiles for workspace panes")
      .addCommand(
        new Command("add")
          .argument("<id>", "Profile id, e.g. metro-dev")
          .argument("<command...>", "After --: /absolute/executable [args...]")
          .description(
            "Approve a command for workspace panes (re-adding an id makes a new revision)",
          )
          .requiredOption("--label <label>", "Display name, e.g. Metro")
          .requiredOption("--role <role>", "dev-server, test, logs or terminal")
          .option("--cwd <subdir>", "Start directory relative to the workspace's project")
          .option("--db <path>", "runtime.db path (default: ~/.threadbase/runtime.db)")
          .action(async (id: string, command: string[], opts) => {
            const { runProfileAdd } = await import("./workspaces");
            const { RuntimeStore, resolveRuntimeDbPath } = await import("../src/db/runtime-store");
            const { WorkspacesRepository } = await import("../src/workspaces/repository");
            const store = RuntimeStore.open(resolveRuntimeDbPath(opts.db));
            const repo = new WorkspacesRepository(store.getDatabase());
            const code = runProfileAdd(id, command, opts, {
              log: { info: (m) => console.log(m), error: (m) => console.error(m) },
              save: (input) => repo.upsertProfile(input),
            });
            store.close();
            process.exit(code);
          }),
      )
      .addCommand(
        new Command("list")
          .description("Show approved launch profiles, with what each runs")
          .option("--db <path>", "runtime.db path (default: ~/.threadbase/runtime.db)")
          .action(async (opts) => {
            const { RuntimeStore, resolveRuntimeDbPath } = await import("../src/db/runtime-store");
            const { WorkspacesRepository } = await import("../src/workspaces/repository");
            const store = RuntimeStore.open(resolveRuntimeDbPath(opts.db));
            const rows = new WorkspacesRepository(store.getDatabase()).listProfiles();
            store.close();
            if (rows.length === 0) console.log("No approved launch profiles.");
            for (const p of rows) {
              console.log(
                `${p.id}  r${p.revision}  ${p.role}  ${p.label}  cwd ./${p.cwdSubdir}  ` +
                  JSON.stringify([p.executable, ...p.args]),
              );
            }
          }),
      )
      .addCommand(
        new Command("revoke")
          .argument("<id>")
          .description(
            "Stop a profile from being launched or restarted; running panes are not touched",
          )
          .option("--db <path>", "runtime.db path (default: ~/.threadbase/runtime.db)")
          .action(async (id: string, opts) => {
            const { RuntimeStore, resolveRuntimeDbPath } = await import("../src/db/runtime-store");
            const { WorkspacesRepository } = await import("../src/workspaces/repository");
            const store = RuntimeStore.open(resolveRuntimeDbPath(opts.db));
            const ok = new WorkspacesRepository(store.getDatabase()).revokeProfile(id);
            store.close();
            console.log(ok ? `Revoked profile ${id}.` : `No approved profile: ${id}`);
            if (!ok) process.exitCode = 1;
          }),
      ),
  )
  .addCommand(
    new Command("revoke")
      .argument("<grantId>")
      .description("End a workspace grant now; workspaces keep running")
      .option("--db <path>", "runtime.db path (default: ~/.threadbase/runtime.db)")
      .action(async (grantId: string, opts) => {
        const { RuntimeStore, resolveRuntimeDbPath } = await import("../src/db/runtime-store");
        const { WorkspacesRepository } = await import("../src/workspaces/repository");
        const store = RuntimeStore.open(resolveRuntimeDbPath(opts.db));
        const ok = new WorkspacesRepository(store.getDatabase()).revokeGrant(grantId);
        store.close();
        console.log(ok ? `Revoked ${grantId}.` : `No active grant: ${grantId}`);
        if (!ok) process.exitCode = 1;
      }),
  );

program
  .command("update")
  .description("Check for streamer updates from GitHub Releases and install them")
  .option("--check", "Check only; do not install", false)
  .option("--version <version>", "Pin to a specific release tag")
  .option("--allow-major", "Allow a major-version bump", false)
  .option("--force", "Skip the active-session defer check", false)
  .option("--dry-run", "Print what would be installed without writing to disk", false)
  .option("-p, --port <number>", "Port of the running streamer for active-session check", "8766")
  .action(async (opts) => {
    const cfg = loadUpdateConfig();
    if (!cfg) {
      log.warn(
        `No update config found at ${UPDATE_CONFIG_PATH}. Create one with at least 'github_repo: owner/name' to enable updates.`,
        undefined,
        "console",
      );
      process.exitCode = 1;
      return;
    }

    try {
      if (opts.check) {
        const result = await checkForUpdate({
          currentVersion: getVersion(),
          config: cfg,
          pinnedVersion: opts.version,
          allowMajor: opts.allowMajor,
        });
        appendUpdateLog(
          `[check] current=${result.current} latest=${result.latest ?? "none"} status=${result.reason}`,
        );
        log.info(`Current : ${result.current}`, undefined, "console");
        log.info(`Latest  : ${result.latest ?? "(none)"}`, undefined, "console");
        log.info(`Channel : ${cfg.channel}`, undefined, "console");
        log.info(`Diff    : ${result.diff ?? "(none)"}`, undefined, "console");
        log.info(`Status  : ${result.reason}`, undefined, "console");
        return;
      }

      const port = Number.parseInt(opts.port, 10);
      const apiKey = loadOrCreateApiKey();

      const result = await runInstall({
        currentVersion: getVersion(),
        config: cfg,
        pinnedVersion: opts.version,
        allowMajor: opts.allowMajor,
        force: opts.force,
        dryRun: opts.dryRun,
        runningServer: { port, apiKey },
      });

      switch (result.kind) {
        case "no-op":
          log.info(`Current : ${result.current}`, undefined, "console");
          log.info(`Latest  : ${result.latest ?? "(none)"}`, undefined, "console");
          log.info(`Status  : ${result.reason}`, undefined, "console");
          break;
        case "unsupported-install":
          log.warn(result.reason, undefined, "console");
          process.exitCode = 2;
          break;
        case "deferred":
          log.warn(`Deferred: ${result.reason}`, undefined, "console");
          process.exitCode = 2;
          break;
        case "dry-run":
          log.info(
            `Would install ${result.latest} from ${result.tarballUrl}`,
            undefined,
            "console",
          );
          break;
        case "installed":
          if (result.restart.method.startsWith("failed:")) {
            log.error(
              `Installed ${result.installed} on disk, but the running service was not updated. Restart: ${result.restart.method}.`,
              undefined,
              "console",
            );
            process.exitCode = 1;
          } else {
            log.info(
              `Installed ${result.installed} (was ${result.previous}). Restart: ${result.restart.method}.`,
              undefined,
              "console",
            );
          }
          if (result.pruned.length > 0) {
            log.info(`Pruned old releases: ${result.pruned.join(", ")}`, undefined, "console");
          }
          break;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      appendUpdateLog(`[error] ${message}`);
      log.error(`Update failed: ${message}`, { error: message }, "console");
      process.exitCode = 1;
    }
  });

program
  .command("pty-host")
  .description(
    "Run the PTY host: owns spawned agent processes so they survive a streamer restart. Started automatically by the streamer; not usually run by hand.",
  )
  .requiredOption(
    "--socket <path>",
    "Unix socket (POSIX) or named pipe (Windows) to listen on. Must match the path derived from the streamer's instance id.",
  )
  .action(async (opts) => {
    const { SessionHost } = await import("../src/pty-host/host");
    const { listenForStreamers } = await import("../src/pty-host/socket");
    const idleReapAfterMs = resolveIdleReapAfterMs();

    let server: Awaited<ReturnType<typeof listenForStreamers>>;
    let host: InstanceType<typeof SessionHost>;
    host = new SessionHost({
      logger: getLogger("pty-host"),
      // Same knob as the streamer-side reaper. 0 means "never reap" there, but SessionHost
      // reads idleAfterMs 0 as "reap at once", so map it to Infinity.
      idleAfterMs: idleReapAfterMs === 0 ? Number.POSITIVE_INFINITY : idleReapAfterMs,
      onShutdown: () => {
        host.dispose();
        server.close(() => process.exit(0));
      },
      onOrphaned: () => {
        host.dispose();
        server.close(() => process.exit(0));
      },
    });
    try {
      server = await listenForStreamers(opts.socket, {
        onConnection: (transport) => host.accept(transport),
      });
    } catch (err) {
      // The common cause is another host already listening, which is not an
      // error worth a stack trace: the streamer's connect-first path handles it.
      log.error(
        `pty-host could not listen on ${opts.socket}: ${err instanceof Error ? err.message : String(err)}`,
        undefined,
        "console",
      );
      process.exit(1);
    }

    log.info(`pty-host listening on ${opts.socket}`, {
      event: "pty_host.listening",
      socket: opts.socket,
    });

    // Signalled teardown kills the agents on the way out. When the host goes
    // away there is nothing left holding their fds, so leaving them running
    // would orphan them with no owner and no reaper.
    const shutdown = (signal: string) => () => {
      log.info(`pty-host stopping on ${signal}`, { event: "pty_host.signal", signal });
      host.dispose();
      server.close();
      process.exit(0);
    };
    process.on("SIGTERM", shutdown("SIGTERM"));
    process.on("SIGINT", shutdown("SIGINT"));
    // Every way out ends here, so the log always records that the host is gone.
    process.on("exit", (code) => {
      log.info(`pty-host exiting with code ${code}`, { event: "pty_host.exit", code });
    });
  });

registerProdCommands(program);
registerRelayCommands(program);

program.parse();
