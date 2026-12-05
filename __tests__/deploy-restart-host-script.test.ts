import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";

const script = resolve(import.meta.dirname, "../scripts/deploy-restart-host.sh");

const A = "aaaaaaaa-0000-4000-8000-000000000001";
const B = "bbbbbbbb-0000-4000-8000-000000000002";

// Stands in for curl against a streamer with two live managed sessions. Every
// request is logged; resume bodies go one per line so a split body shows up.
const CURL_STUB = `#!/usr/bin/env bash
url="" body="" code_fmt=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -d) body="$2"; shift ;;
    -w) code_fmt="$2"; shift ;;
    http://*) url="$1" ;;
  esac
  shift
done
echo "$url" >> "$STATE/requests"
case "$url" in
  */api/sessions)
    [[ -n "\${FAIL_LIST:-}" ]] && exit 22
    if [[ -f "$STATE/stopped" && -z "\${STOP_IGNORED:-}" ]]; then echo '{"sessions":[]}'
    else echo '{"sessions":[{"id":"${A}","ownership":"managed","ptyAttached":true},{"id":"${B}","ownership":"managed","ptyAttached":true},{"id":"c","ownership":"external","ptyAttached":false}]}'
    fi ;;
  */stop) touch "$STATE/stopped"; printf 200 ;;
  */api/sessions/resume)
    echo "$body" >> "$STATE/bodies"
    if [[ -n "\${FAIL_RESUME:-}" ]]; then printf '{"error":"Missing sessionId"}\\n400'
    elif [[ -n "\${BUSY_FIRST:-}" && "$body" == *"${A}"* && "$(grep -c "${A}" "$STATE/bodies")" -le "$BUSY_FIRST" ]]; then
      printf '{"code":"CONVERSATION_BUSY","reasonCode":"%s"}\\n409' "\${BUSY_REASON:-CODEX_SESSION_ACTIVE}"
    else printf '{}\\n201'; fi ;;
  */healthz) echo '{"ok":true}' ;;
esac
`;

const STUBS: Record<string, string> = {
  curl: CURL_STUB,
  npm: `#!/usr/bin/env bash\necho "$*" >> "$STATE/npm"\n`,
  sqlite3: "#!/usr/bin/env bash\nexit 0\n",
  sleep: "#!/usr/bin/env bash\nexit 0\n",
  ps: `#!/usr/bin/env bash
pid=100; [[ -f "$STATE/npm" ]] && pid=200
echo "$pid node $HOME/.threadbase/cli.js pty-host --socket x"
`,
};

describe.skipIf(process.platform === "win32")("deploy-restart-host.sh", () => {
  let root: string;
  let state: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "drh-"));
    state = join(root, "state");
    for (const dir of ["state", "bin", "home/.threadbase", "repo/scripts"]) {
      mkdirSync(join(root, dir), { recursive: true });
    }
    for (const [name, body] of Object.entries(STUBS)) {
      writeFileSync(join(root, "bin", name), body);
      chmodSync(join(root, "bin", name), 0o755);
    }
    writeFileSync(join(root, "home/.threadbase/server.yaml"), "api_key: tb_test\n");
    copyFileSync(script, join(root, "repo/scripts/deploy-restart-host.sh"));
    const git = (...args: string[]) =>
      execFileSync(
        "git",
        [
          "-c",
          "user.name=t",
          "-c",
          "user.email=t@example.com",
          "-c",
          "commit.gpgsign=false",
          "-c",
          "core.hooksPath=/dev/null",
          ...args,
        ],
        { cwd: join(root, "repo"), env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } },
      );
    git("init", "-q");
    git("add", ".");
    git("commit", "-qm", "init");
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  // /bin/bash on purpose: on macOS it is 3.2, the shell that split the body.
  const run = (args: string[], env: Record<string, string> = {}) =>
    spawnSync("/bin/bash", [join(root, "repo/scripts/deploy-restart-host.sh"), ...args], {
      encoding: "utf8",
      env: {
        ...env,
        HOME: join(root, "home"),
        STATE: state,
        PATH: [join(root, "bin"), dirname(process.execPath), process.env.PATH].join(delimiter),
      },
    });

  const lines = (name: string) =>
    existsSync(join(state, name)) ? readFileSync(join(state, name), "utf8").trim().split("\n") : [];

  it("stops, deploys, and sends one whole resume body per session", () => {
    const result = run([A, B]);

    expect(lines("bodies").map((line) => JSON.parse(line))).toEqual([
      { sessionId: A, force: true },
      { sessionId: B, force: true },
    ]);
    expect(lines("npm")).toEqual(["run deploy:force"]);
    expect(result.stdout).toContain("HOST REPLACED: yes");
    expect(result.status).toBe(0);
  });

  it("changes nothing when the session list cannot be read", () => {
    const result = run([A, B], { FAIL_LIST: "1" });

    expect(result.stdout).toContain("STOP");
    expect(lines("requests").filter((url) => url.endsWith("/stop"))).toEqual([]);
    expect(lines("npm")).toEqual([]);
    expect(result.status).not.toBe(0);
  });

  it("changes nothing when a live session was not named", () => {
    const result = run([A]);

    expect(result.stdout).toContain(`unnamed live session ${B}`);
    expect(lines("requests").filter((url) => url.endsWith("/stop"))).toEqual([]);
    expect(lines("npm")).toEqual([]);
    expect(result.status).not.toBe(0);
  });

  it("does not deploy while a session is still live, and resumes anyway", () => {
    const result = run([A, B], { STOP_IGNORED: "1" });

    expect(lines("npm")).toEqual([]);
    expect(lines("bodies")).toHaveLength(2);
    expect(result.status).not.toBe(0);
  });

  it("prints the server's reply and fails when a resume is refused", () => {
    const result = run([A, B], { FAIL_RESUME: "1" });

    expect(result.stdout).toContain('FAILED 400 {"error":"Missing sessionId"}');
    expect(result.status).not.toBe(0);
  });

  it("retries a Codex rollout 409 until the session resumes", () => {
    const result = run([A, B], { BUSY_FIRST: "2" });

    expect(lines("bodies").filter((line) => line.includes(A))).toHaveLength(3);
    expect(result.stdout).toContain("codex rollout busy, retry 2/24");
    expect(result.status).toBe(0);
  });

  it("gives up after 24 tries on a Codex rollout that stays busy", () => {
    const result = run([A, B], { BUSY_FIRST: "99" });

    expect(lines("bodies").filter((line) => line.includes(A))).toHaveLength(24);
    expect(result.stdout).toContain("FAILED 409");
    expect(result.status).not.toBe(0);
  });

  it("does not retry a 409 that is not the Codex rollout refusal", () => {
    const result = run([A, B], { BUSY_FIRST: "99", BUSY_REASON: "OTHER" });

    expect(lines("bodies").filter((line) => line.includes(A))).toHaveLength(1);
    expect(result.status).not.toBe(0);
  });

  it("skips the resume with --no-resume", () => {
    const result = run(["--no-resume", A, B]);

    expect(lines("bodies")).toEqual([]);
    expect(result.status).toBe(0);
  });
});
