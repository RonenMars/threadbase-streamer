import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const deployScript = readFileSync(resolve(import.meta.dirname, "../scripts/deploy.sh"), "utf8");

describe("POSIX deploy script", () => {
  it("builds the CLI before running the tests that launch it", () => {
    const deploy = deployScript.slice(deployScript.indexOf("cmd_deploy() {"));
    const build = deploy.indexOf("npm run build");
    expect(build).toBeGreaterThan(-1);
    expect(deploy.indexOf("npm test")).toBeGreaterThan(build);
  });

  // `cp -r src dst` copies the source INTO dst when dst already exists, so an
  // unguarded copy nested another copy at dst/$mod/$mod on every deploy after
  // the first. deploy.ps1 had the same defect for node-pty; this loop covers
  // all four native modules at once, so it could nest four of them.
  const nativeCopyLoop = (() => {
    const start = deployScript.indexOf("for mod in node-pty better-sqlite3");
    expect(start).toBeGreaterThan(-1);
    const end = deployScript.indexOf("done", start);
    expect(end).toBeGreaterThan(start);
    return deployScript.slice(start, end);
  })();

  it("stages native dependencies in a fresh release directory", () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal shell parameter
    expect(deployScript).toContain('mktemp -d "$RELEASES_DIR/cli.${sha}.XXXXXX"');
    expect(nativeCopyLoop).toContain('"$release_dir/node_modules/$mod"');
    expect(nativeCopyLoop).not.toContain("rm -rf");
    expect(deployScript).not.toContain('rm -rf "$RELEASES_DIR/migrations"');
  });

  describe("menubar update", () => {
    const menubarUpdate = (() => {
      const start = deployScript.indexOf("ensure_menubar_current() {");
      expect(start).toBeGreaterThan(-1);
      // "\n}" rather than "\n}\n": a Windows checkout has CRLF line endings.
      const end = deployScript.indexOf("\n}", start);
      expect(end).toBeGreaterThan(start);
      return deployScript.slice(start, end);
    })();

    // A `git pull` that bumps the pointer leaves the submodule checkout at the
    // old commit, so the checkout's package.json names the version already
    // installed and the update would never fire.
    it("reads the pinned version from the recorded pointer, not the checkout", () => {
      expect(menubarUpdate).toContain("rev-parse -q --verify HEAD:vendor/menubar");
      expect(menubarUpdate).toContain('show "$sha:package.json"');
      expect(menubarUpdate).not.toContain('"$sub/package.json"');
    });

    it("only installs a strictly newer version", () => {
      expect(menubarUpdate).toContain("semver.gt(process.argv[1], process.argv[2])");
      expect(menubarUpdate).toContain('"$pinned" "$installed"');
    });

    it("verifies the download before quitting the app, and quits before replacing it", () => {
      const verify = menubarUpdate.indexOf("codesign --verify --deep --strict");
      const gatekeeper = menubarUpdate.indexOf("spctl -a");
      const team = menubarUpdate.indexOf('[[ "$(menubar_team_id "$src")" != "$team" ]]');
      const quit = menubarUpdate.indexOf("to quit");
      const replace = menubarUpdate.indexOf('mv "$target" "$previous"');
      expect(verify).toBeGreaterThan(-1);
      expect(gatekeeper).toBeGreaterThan(verify);
      // Gatekeeper alone accepts any notarized developer; the team must match
      // the app already installed.
      expect(team).toBeGreaterThan(gatekeeper);
      expect(quit).toBeGreaterThan(team);
      expect(replace).toBeGreaterThan(quit);
    });

    it("runs after the healthcheck and cannot fail the deploy", () => {
      const deploy = deployScript.slice(deployScript.indexOf("cmd_deploy() {"));
      const healthcheck = deploy.indexOf("cmd_kickstart_and_healthcheck");
      const call = deploy.indexOf("ensure_menubar_current || warn");
      expect(healthcheck).toBeGreaterThan(-1);
      expect(call).toBeGreaterThan(healthcheck);
    });
  });

  // The forced-deploy stamp used `git status --porcelain`, which also counts
  // untracked files, so a tree the gate had passed as clean (an untracked
  // HANDOFF.md) still produced a `<sha>-dirty-<ts>` release. The stamp must
  // ask the same question as the gate.
  it("stamps a forced release dirty by the same test the gate uses", () => {
    const stamp = deployScript.slice(deployScript.indexOf('[[ "$force" == "--force" ]] && [[ -n'));
    const line = stamp.slice(0, stamp.indexOf("\n"));
    expect(line).toContain("git diff --name-only HEAD");
    expect(line).not.toContain("status --porcelain");
  });

  describe("menubar submodule sync", () => {
    // A `git pull` that bumps the pointer leaves the checkout behind it, which
    // git reports as a modified tree: the deploy refused it as dirty, or under
    // --force stamped the release `-dirty`.
    it("syncs the checkout before the dirty-tree check reads it", () => {
      const check = deployScript.slice(deployScript.indexOf("cmd_predeploy_check() {"));
      const sync = check.indexOf("sync_menubar_submodule || true");
      const dirty = check.indexOf("git diff --name-only HEAD");
      expect(sync).toBeGreaterThan(-1);
      expect(dirty).toBeGreaterThan(sync);
    });

    // `git submodule update` on a checkout someone is working in moves their
    // HEAD off their commits, so only a clean, strictly-behind checkout moves.
    it("moves only a clean checkout that is behind the pinned commit", () => {
      const start = deployScript.indexOf("sync_menubar_submodule() {");
      const sync = deployScript.slice(start, deployScript.indexOf("\n}", start));
      const clean = sync.indexOf('[[ -z "$(git -C "$sub" status --porcelain');
      const behind = sync.indexOf('merge-base --is-ancestor "$head" "$pinned"');
      const update = sync.indexOf("submodule update --init vendor/menubar");
      expect(clean).toBeGreaterThan(-1);
      expect(behind).toBeGreaterThan(clean);
      expect(update).toBeGreaterThan(behind);
    });
  });

  it("sets launchd NumberOfFiles to 65536 and heals the previous 16384 cap", () => {
    expect(deployScript).toMatch(/<key>NumberOfFiles<\/key>\s*<integer>65536<\/integer>/);
    expect(deployScript).toContain("plist SoftResourceLimits is still 16384 — rewriting to 65536");
  });

  // Runs the real function against a stubbed curl: one live PTY session, and
  // /api/info answering with whatever `info` is. No TTY, so a refusal exits 1.
  describe.skipIf(process.platform === "win32")("live-session check", () => {
    const fn = (() => {
      const start = deployScript.indexOf("check_active_sessions() {");
      expect(start).toBeGreaterThan(-1);
      const end = deployScript.indexOf("\n}", start);
      expect(end).toBeGreaterThan(start);
      return deployScript.slice(start, end + 2);
    })();

    const run = (info: string) => {
      const dir = mkdtempSync(join(tmpdir(), "tb-deploy-check-"));
      try {
        writeFileSync(join(dir, "server.yaml"), "api_key: tb_test\n");
        writeFileSync(join(dir, "info.json"), info);
        const curl = join(dir, "curl");
        writeFileSync(
          curl,
          `#!/usr/bin/env bash\nfor a; do url="$a"; done\ncase "$url" in\n  */api/sessions) printf '[{"id":"a","ptyAttached":true}]' ;;\n  */api/info) cat "${dir}/info.json" ;;\nesac\n`,
        );
        chmodSync(curl, 0o755);
        const script = [
          "set -euo pipefail",
          'ok() { echo "OK $*"; }; warn() { echo "WARN $*"; }; err() { echo "ERR $*"; }',
          "read_yaml_key() { echo false; }",
          `INSTALL_DIR='${dir}'; PORT=1`,
          fn,
          'check_active_sessions ""',
          "echo PROCEEDED",
        ].join("\n");
        return spawnSync("bash", ["-c", script], {
          encoding: "utf8",
          input: "",
          env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    it("proceeds when the sessions are held by the pty-host", () => {
      const r = run('{"version":"1","ptyHost":true}');
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("held by the pty-host");
      expect(r.stdout).toContain("PROCEEDED");
    });

    it("refuses when the run uses in-process PTYs", () => {
      const r = run('{"version":"1","ptyHost":false}');
      expect(r.status).toBe(1);
      expect(r.stdout).toContain("1 live PTY session(s)");
      expect(r.stdout).not.toContain("PROCEEDED");
    });

    it("refuses when an older server does not report ptyHost", () => {
      const r = run('{"version":"1"}');
      expect(r.status).toBe(1);
      expect(r.stdout).not.toContain("PROCEEDED");
    });
  });
});
