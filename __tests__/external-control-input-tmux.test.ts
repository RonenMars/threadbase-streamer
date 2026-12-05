import Database from "better-sqlite3";
import { execFileSync } from "child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { resolveMigrationsDir, runSqliteMigrations } from "../src/db/sqlite-migrate";
import { ExternalControlReceiptsRepository } from "../src/services/external-control/receipts";
import { ExternalControlGrantsRepository } from "../src/services/external-control/repository";
import { type ResolverDeps, resolveBinding } from "../src/services/external-control/resolver";
import { ExternalControlService } from "../src/services/external-control/service";
import type { Principal } from "../src/services/security/capabilities";
import { createTmuxExec } from "../src/tmux/client";
import { processStartToken, readProcessTable } from "../src/tmux/process-table";
import type { DiscoveredProcess } from "../src/types";

/**
 * Connect live phase 2 against a real tmux server on an isolated socket: the
 * whole connect → type → Enter → disconnect path lands exactly the intended
 * bytes in the agent's pane and nothing anywhere else, and a pane whose agent
 * has exited takes nothing. Stand-in processes, not a real Claude or Codex.
 */

function findTmux(): string | null {
  try {
    return execFileSync("sh", ["-c", "command -v tmux"], { encoding: "utf8" }).trim() || null;
  } catch {
    return null;
  }
}

const TMUX = process.platform === "win32" ? null : findTmux();
const CONV = "conv-live";

async function waitFor<T>(fn: () => T | Promise<T>, ok: (v: T) => boolean, ms = 5_000): Promise<T> {
  const end = Date.now() + ms;
  let v = await fn();
  while (!ok(v) && Date.now() < end) {
    await new Promise((r) => setTimeout(r, 50));
    v = await fn();
  }
  return v;
}

describe.skipIf(!TMUX)("Connect live input on a real tmux server", () => {
  let dir: string;
  let sock: string;
  let db: Database.Database;
  const raw = (...args: string[]) =>
    execFileSync(TMUX as string, ["-S", sock, "-f", "/dev/null", ...args], {
      encoding: "utf8",
      env: { ...process.env, TMUX: "" },
    });
  const read = (file: string) => {
    try {
      return readFileSync(file, "utf8");
    } catch {
      return "";
    }
  };

  /** A pane whose foreground program records every byte it reads, under a shell that survives it. */
  function recorderPane(name: string): { paneId: `%${number}`; file: string } {
    const file = join(dir, `${name}.rec`);
    const cmd = `stty raw -echo; cat > '${file}'; exec sleep 600`;
    const out = raw("new-window", "-d", "-P", "-F", "#{pane_id}", "-n", name, "sh", "-c", cmd);
    return { paneId: out.trim() as `%${number}`, file };
  }

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "tb-extin-"));
    chmodSync(dir, 0o700);
    sock = join(dir, "s");
    raw("new-session", "-d", "-s", "main", "-x", "100", "-y", "20", "sleep", "600");
  });

  afterAll(() => {
    try {
      raw("kill-server");
    } catch {}
    db?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("types text and Enter into the bound pane only, and refuses once the agent is gone", async () => {
    const target = recorderPane("target");
    const bystander = recorderPane("bystander");
    const shellPid = Number(
      raw("display-message", "-p", "-t", target.paneId, "#{pane_pid}").trim(),
    );
    const catPid = await waitFor(
      async () =>
        [...(await readProcessTable()).values()].find((r) => r.ppid === shellPid)?.pid ?? 0,
      (p) => p > 0,
    );
    expect(catPid).toBeGreaterThan(0);

    const exec = createTmuxExec(TMUX as string);
    const agent: DiscoveredProcess = {
      pid: catPid,
      provider: "claude-code",
      projectPath: dir,
      projectName: "x",
      branch: "",
      conversationId: CONV,
      startedAt: new Date(),
    };
    const resolver: ResolverDeps = {
      exec,
      sockets: [sock],
      bootId: async () => "boot",
      processTable: readProcessTable,
      startToken: processStartToken,
      currentConversation: async () => CONV,
      otherAgentPids: () => [],
      env: { TMUX_TMPDIR: join(dir, "none") },
    };

    db = new Database(":memory:");
    runSqliteMigrations(db, resolveMigrationsDir("runtime-migrations"));
    const grants = new ExternalControlGrantsRepository(db);
    const receipts = new ExternalControlReceiptsRepository(db);
    const service = new ExternalControlService({
      config: () => ({ enabled: true, tmuxPath: TMUX as string, sockets: [sock] }),
      sessionStore: {
        externalFor: (id: string) => (id === CONV ? agent : null),
        externalProcesses: () => [agent],
      },
      grants: () => grants,
      receipts: () => receipts,
      resolverDeps: () => resolver,
      versionCheck: async () => true,
    });

    const bound = await resolveBinding(agent, CONV, resolver);
    expect(bound.ok).toBe(true);
    if (!bound.ok) return;
    expect(bound.binding.pane.paneId).toBe(target.paneId);
    grants.create({
      deviceId: "dev1",
      sessionId: CONV,
      bindingFingerprint: bound.binding.fingerprint,
      scopes: ["screen", "input"],
      ttlMs: 60_000,
    });
    const phone: Principal = {
      kind: "device",
      deviceId: "dev1",
      capabilities: ["session:control"],
    };

    const lease = await service.connect(CONV, phone, { bindingId: bound.binding.bindingId });
    expect(lease.ok).toBe(true);
    if (!lease.ok) return;
    const ids = { bindingId: lease.bindingId, leaseId: lease.leaseId };
    const screenRevision = async () => {
      const s = await service.screen(CONV, phone);
      if (!s.ok) throw new Error(s.code);
      return s.screen.screenRevision;
    };

    const text = "review; then stop #{pane_id} 🙂";
    const typed = await service.input(CONV, phone, {
      ...ids,
      operationId: "op_real_text",
      expectedRevision: 0,
      screenRevision: await screenRevision(),
      action: { type: "text", text },
    });
    expect(typed).toMatchObject({ ok: true, revision: 1 });
    // Text alone never submits.
    expect(
      await waitFor(
        () => read(target.file),
        (s) => s === text,
      ),
    ).toBe(text);

    const enter = await service.input(CONV, phone, {
      ...ids,
      operationId: "op_real_enter",
      expectedRevision: 1,
      screenRevision: await screenRevision(),
      action: { type: "key", key: "enter" },
    });
    expect(enter).toMatchObject({ ok: true, revision: 2 });
    expect(
      await waitFor(
        () => read(target.file),
        (s) => s.endsWith("\r"),
      ),
    ).toBe(`${text}\r`);
    expect(read(bystander.file)).toBe("");

    expect(service.disconnect(phone, ids)).toEqual({ ok: true, released: true });

    // The agent exits; its shell runs `sleep` on the same pane. Nothing reaches it.
    process.kill(catPid, "SIGKILL");
    await waitFor(
      async () => (await readProcessTable()).has(catPid),
      (alive) => !alive,
    );
    const again = await service.connect(CONV, phone, { bindingId: bound.binding.bindingId });
    expect(again.ok).toBe(false);
    expect(read(target.file)).toBe(`${text}\r`);
  });
});
