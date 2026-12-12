#!/usr/bin/env bash
# Deploy this checkout to the local macOS streamer AND restart the pty-host.
#
# A plain deploy leaves a pty-host that holds live sessions running its old build:
# it is replaced only when it comes from another build and holds no session as the
# new streamer starts. So this stops every live managed session, runs
# `npm run deploy:force`, then resumes them.
#
# deploy:force skips lint and tests, so run them first. The sessions are down for
# the whole run.
#
# Usage: scripts/deploy-restart-host.sh [--no-resume] <session-id>...
#   Name every live managed session you agree to stop. If another one is live,
#   the script exits before changing anything.
#
# Stopping a session kills its child processes. To run this from a Threadbase
# session, start it detached, with a delay so the session can finish its reply:
#   START_DELAY=60 python3 -c 'import subprocess,sys; subprocess.Popen(sys.argv[1:],
#     start_new_session=True, stdin=subprocess.DEVNULL,
#     stdout=open("/tmp/deploy-report.txt","w"), stderr=subprocess.STDOUT)' \
#     "$PWD/scripts/deploy-restart-host.sh" <session-id>...
set -uo pipefail

say() { echo "$(date +%H:%M:%S) $*"; }
die() { say "STOP $*"; exit 1; }

resume_after=1
if [[ "${1:-}" == "--no-resume" ]]; then resume_after=; shift; fi
for arg in "$@"; do
  [[ "$arg" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || die "not a session id: $arg"
done
allowed=" $* "

cd "$(dirname "$0")/.." || die "cannot enter the checkout"
tb="$HOME/.threadbase"
base="http://127.0.0.1:8766"
key=$(awk '/^api_key:/{gsub(/["\047]/, "", $2); print $2}' "$tb/server.yaml")
[[ -n "$key" ]] || die "no api_key in $tb/server.yaml"

# The header goes through a file descriptor so the key never shows up in `ps`.
api() { curl -s -m 60 -H @<(printf 'Authorization: Bearer %s\n' "$key") "$@"; }

# Ids of live managed sessions. Fails when the list cannot be read, so that an
# unreachable server is never mistaken for one with nothing running.
attached() {
  api -f --retry 10 --retry-delay 3 --retry-all-errors "$base/api/sessions" | node -e '
    const body = JSON.parse(require("fs").readFileSync(0, "utf8"));
    const sessions = Array.isArray(body) ? body : body.sessions;
    console.log(sessions.filter((s) => s.ownership === "managed" && s.ptyAttached).map((s) => s.id).join(" "));
  '
}

host_pid() {
  ps -axo pid=,command= |
    awk -v dir="$tb/" 'index($0, dir) && /(cli\.js|launchd-entry\.cjs) pty-host/ {print $1}' |
    paste -sd' ' -
}

resume() {
  local body out code try
  # Build the JSON here, never inline in a "$(...)" that is an argument, as in
  # say "... $(curl -d "{...}")": macOS bash 3.2 brace-expands it and sends two
  # broken halves.
  body=$(printf '{"sessionId":"%s","force":true}' "$1")
  # A Codex rollout can still be held right after the restart: the shared
  # codex app-server daemon holds a stopped rollout for about 5 min. The 409
  # clears on its own, so retry that one refusal and nothing else.
  for try in $(seq 1 24); do
    out=$(api -X POST -H 'Content-Type: application/json' -d "$body" -w '\n%{http_code}' "$base/api/sessions/resume")
    code=${out##*$'\n'}
    [[ "$code" == 409 && "$out" == *CODEX_SESSION_ACTIVE* ]] || break
    say "resume $1: codex rollout busy, retry $try/24"
    sleep 15
  done
  if [[ "$code" == 2* ]]; then
    say "resume $1: $code"
  else
    say "resume $1: FAILED $code ${out%$'\n'*}"
    return 1
  fi
}

command -v npm >/dev/null || die "npm is not on PATH"
command -v node >/dev/null || die "node is not on PATH"
dirty=$(git status --porcelain) || die "git status failed"
[[ -z "$dirty" ]] || die "the working tree is not clean"

sleep "${START_DELAY:-0}"
say "deploying $(git rev-parse --short=8 HEAD)"

live=$(attached) || die "cannot read the session list"
for id in $live; do
  [[ "$allowed" == *" $id "* ]] || die "unnamed live session $id; nothing stopped, not deployed"
done
old_host=$(host_pid)
say "pty-host before: ${old_host:-none}; live sessions: ${live:-none}"

backup="$tb/backups/pre-deploy-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$backup" && chmod 700 "$backup" &&
  sqlite3 "$tb/runtime.db" ".backup '$backup/runtime.db'" &&
  cp "$tb/server.yaml" "$backup/" || die "backup failed"
say "backup $backup"

# A stop forgets a session that was never prompted, and does not say so in its
# reply: the server then answers 404 for the id, and 200 for one it kept. Ask
# now, not after the restart, when a 404 can also mean a stopped session with
# history that the new server did not reload.
removed=" "
for id in $live; do
  code=$(api -o /dev/null -w '%{http_code}' -X POST "$base/api/sessions/$id/stop")
  say "stop $id: $code"
  if [[ "$code" == 2* && "$(api -o /dev/null -w '%{http_code}' "$base/api/sessions/$id")" == 404 ]]; then
    removed+="$id "
  fi
done
sleep 8

failed=0
if left=$(attached) && [[ -z "$left" ]]; then
  say "deploy start (log: $backup/deploy.log)"
  npm run deploy:force >"$backup/deploy.log" 2>&1
  rc=$?
  say "deploy_exit=$rc"
  [[ $rc -eq 0 ]] || failed=1
  sleep 10
  say "healthz: $(api -f --retry 15 --retry-delay 3 --retry-all-errors "$base/healthz" | cut -c1-200)"
  new_host=$(host_pid)
  if [[ -z "$old_host$new_host" ]]; then
    say "no pty-host running (ptyHost flag off)"
  elif [[ -n "$new_host" && "$new_host" != "$old_host" ]]; then
    say "HOST REPLACED: yes (${old_host:-none} -> $new_host)"
  else
    say "HOST REPLACED: NO"
    failed=1
  fi
else
  say "not deploying: sessions still live, or the list is unreadable: ${left:-unknown}"
  failed=1
fi

# Resume even after a failed deploy, so no session is left stopped.
if [[ -n "$resume_after" ]]; then
  for id in $live; do
    if [[ "$removed" == *" $id "* ]]; then
      say "resume $id: skipped, the stop removed it (never prompted, so no history to resume)"
      continue
    fi
    resume "$id" || failed=1
    sleep 15
  done
fi

if [[ $failed -eq 0 ]]; then say "DONE"; else say "DONE with errors"; fi
exit $failed
