#!/usr/bin/env bash
# Deploy/rollback/status helper for the local launchd-managed threadbase-streamer.
#
# Usage:
#   scripts/deploy.sh                       # build + deploy current HEAD
#   scripts/deploy.sh --force               # deploy even if working tree is dirty / not on main
#   scripts/deploy.sh --skip-tests          # skip lint + tests only (still enforces branch/dirty checks)
#   scripts/deploy.sh --clear-logs          # clear stdout/stderr logs after deploy (default: preserve)
#   scripts/deploy.sh --install-shim=<m>    # m = standard|user-local|custom|skip; non-interactive choice
#                                           #   for the global `threadbase-streamer` shim. Default: prompt.
#   scripts/deploy.sh --path-update=<m>     # m = print|auto|skip; how to handle PATH not containing the
#                                           #   install dir. Default: prompt.
#   scripts/deploy.sh setup                 # first-time: write launchd plist + ask about auto-startup
#   scripts/deploy.sh rollback              # repoint cli.js to the previous release
#   scripts/deploy.sh status                # show current release, PID, and recent releases
#   scripts/deploy.sh healthcheck           # probe /healthz on the running server
#   scripts/deploy.sh restart               # kickstart + healthcheck (auto-clears EADDRINUSE once)
#   scripts/deploy.sh free-port             # kill stale threadbase listener on $PORT
#   scripts/deploy.sh menubar               # update the installed menubar app if vendor/menubar pins a newer
#                                           #   version (also runs at the end of every deploy)
#
# Layout:
#   ~/.threadbase/cli.js                     -> symlink into releases/
#   ~/.threadbase/releases/cli.<sha>.cjs     -> versioned build artifacts
#   ~/.threadbase/releases/.history          -> append-only log of activated releases
set -euo pipefail

# Under `npm run`, node_modules/.bin comes first on PATH, and semantic-release
# installs its own npm 11 there. Run the npm that launched this script instead,
# or every nested npm call warns `Unknown env config "global-ignore-file"`.
if [[ -n "${npm_execpath:-}" ]]; then
  npm() { node "$npm_execpath" "$@"; }
fi

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
INSTALL_DIR="${THREADBASE_INSTALL_DIR:-$HOME/.threadbase}"
RELEASES_DIR="$INSTALL_DIR/releases"
HISTORY_FILE="$RELEASES_DIR/.history"
ACTIVE_LINK="$INSTALL_DIR/cli.js"
LAUNCHD_LABEL="com.ronen.threadbase"
NIGHTLY_RESTART_LABEL="com.ronen.threadbase-nightly-restart"
PORT="${THREADBASE_PORT:-8766}"
HEALTH_URL="${THREADBASE_HEALTH_URL:-http://localhost:$PORT/healthz}"
# Two builds: the active one plus one for `deploy rollback` (#900).
KEEP_RELEASES=2

# --- logging -----------------------------------------------------------------
# Leveled, timestamped logging. Every line carries an ISO-8601 local timestamp
# and a level word so redirected prod logs (launchd/systemd/Task Scheduler) are
# self-describing and line up with ~/.threadbase/update.log. LOG_LEVEL=debug
# surfaces debug lines (default: info). Colors are suppressed when stdout is not
# a TTY (logs captured to a file) or when NO_COLOR is set, so redirected logs
# stay free of escape codes.
LOG_LEVEL="${LOG_LEVEL:-info}"
if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then _log_color=1; else _log_color=0; fi
_log_ts()   { date '+%Y-%m-%dT%H:%M:%S%z'; }
_log_emit() { # <level> <ansi> <symbol> <stream:1|2> <msg...>
  local level="$1" ansi="$2" symbol="$3" stream="$4"; shift 4
  local prefix="" suffix=""
  if [ "$_log_color" = 1 ]; then prefix="\033[${ansi}m"; suffix="\033[0m"; fi
  local line
  line="$(printf '%b%s %-5s %s%b %s' "$prefix" "$(_log_ts)" "$level" "$symbol" "$suffix" "$*")"
  if [ "$stream" = 2 ]; then printf '%s\n' "$line" >&2; else printf '%s\n' "$line"; fi
}
debug() { [ "$LOG_LEVEL" = debug ] && _log_emit DEBUG '1;90' '·' 2 "$@"; return 0; }
info()  { _log_emit INFO  '1;34' '▶' 1 "$@"; }
log()   { info "$@"; }                       # backward-compatible alias
ok()    { _log_emit INFO  '1;32' '✓' 1 "$@"; }
warn()  { _log_emit WARN  '1;33' '!' 2 "$@"; }
err()   { _log_emit ERROR '1;31' '✗' 2 "$@"; }

# shellcheck source=lib/prune-builds.sh
. "$REPO_ROOT/scripts/lib/prune-builds.sh"

# Global-shim installer (creates `threadbase-streamer` on PATH).
# shellcheck source=lib/install-shim.sh
. "$REPO_ROOT/scripts/lib/install-shim.sh"

# Read a single scalar key from server.yaml (returns empty if unset/missing).
read_yaml_key() {
  local key="$1" yaml="$INSTALL_DIR/server.yaml"
  [[ -f "$yaml" ]] || return 0
  grep -E "^${key}:" "$yaml" \
    | sed "s/^${key}:[[:space:]]*//" | sed 's/[[:space:]]*$//' | head -1
}

# Upsert a single scalar key in server.yaml (replace in place, else append).
write_yaml_key() {
  local key="$1" value="$2" yaml="$INSTALL_DIR/server.yaml" tmp
  tmp="$(mktemp)"
  if [[ -f "$yaml" ]] && grep -q "^${key}:" "$yaml"; then
    awk -v k="$key" -v v="$value" '$0 ~ "^"k":" {print k": "v; next} {print}' "$yaml" > "$tmp"
    mv "$tmp" "$yaml"
  elif [[ -f "$yaml" ]]; then
    printf '%s: %s\n' "$key" "$value" >> "$yaml"
    rm -f "$tmp"
  else
    mkdir -p "$INSTALL_DIR"
    printf '%s: %s\n' "$key" "$value" > "$yaml"
    chmod 600 "$yaml"
    rm -f "$tmp"
  fi
}

# Before deploying, warn if the published npm release of @threadbase-sh/streamer
# is NEWER than the local package.json (i.e. this checkout is behind the
# registry). Offers to `git pull origin main` and redeploy the newer tree.
#
# Skipped silently when:
#   - stdin is not a TTY (launchd/--prod/CI — never block on input)
#   - the npm registry is unreachable (offline / npm down)
#   - local is equal-to or ahead-of the published version
#
# A persisted decision in server.yaml (`deploy_version_prompt: always_yes` /
# `always_no`) auto-answers the prompt without asking.
cmd_version_check() {
  [[ -t 0 ]] || return 0                         # non-interactive → skip
  command -v npm >/dev/null 2>&1 || return 0

  local local_ver published_ver
  local_ver="$(node -p 'require("'"$REPO_ROOT"'/package.json").version' 2>/dev/null)" || return 0
  [[ -n "$local_ver" ]] || return 0

  # `npm view` with a hard timeout so an offline/slow registry can't hang the
  # deploy. Any failure or empty result → treat as "cannot check" and skip.
  published_ver="$(npm view @threadbase-sh/streamer version --registry https://registry.npmjs.org/ 2>/dev/null)" || return 0
  [[ -n "$published_ver" ]] || return 0

  # Only prompt when published > local (behind). Uses the installed `semver`
  # dep; on any comparison error, fall back to "differ" being non-blocking.
  local behind
  behind="$(node -e '
    try {
      const semver = require("'"$REPO_ROOT"'/node_modules/semver");
      process.stdout.write(semver.gt(process.argv[2], process.argv[1]) ? "1" : "0");
    } catch { process.stdout.write("0"); }
  ' "$local_ver" "$published_ver" 2>/dev/null)" || return 0
  [[ "$behind" == "1" ]] || return 0

  warn "a newer streamer is published on npm: $published_ver (local: $local_ver)"

  # Honor a persisted decision if present.
  local saved decision=""
  saved="$(read_yaml_key deploy_version_prompt)"
  case "$saved" in
    always_yes) decision="y"; log "deploy_version_prompt=always_yes — updating" ;;
    always_no)  decision="n"; log "deploy_version_prompt=always_no — deploying local as-is" ;;
  esac

  if [[ -z "$decision" ]]; then
    printf '  Update to the published version before deploying? [(y)es / (n)o / (A)lways yes / (N)ever] '
    local ans; read -r ans
    case "$ans" in
      y|Y|yes)   decision="y" ;;
      A)         decision="y"; write_yaml_key deploy_version_prompt always_yes; ok "saved: always update" ;;
      N)         decision="n"; write_yaml_key deploy_version_prompt always_no;  ok "saved: never update" ;;
      *)         decision="n" ;;   # default No
    esac
  fi

  [[ "$decision" == "y" ]] || { log "deploying local version as-is"; return 0; }

  # Confirm the actual update action: pull origin/main then continue, or abort.
  printf '  git pull origin main and update automatically, or abort this deploy? [(p)ull / (a)bort] '
  local act; read -r act
  case "$act" in
    p|P|pull)
      log "pulling origin main"
      ( cd "$REPO_ROOT" && git pull origin main ) || { err "git pull failed — aborting deploy"; exit 1; }
      ok "pulled; continuing deploy on updated tree"
      ;;
    *)
      err "aborting deploy at user request"
      exit 1
      ;;
  esac
}

cmd_check_browse_root() {
  local yaml="$INSTALL_DIR/server.yaml"
  local current=""

  if [[ -f "$yaml" ]]; then
    current="$(grep -E '^browse_root:' "$yaml" | sed 's/^browse_root:[[:space:]]*//' | sed 's/[[:space:]]*$//' | head -1)"
  fi

  if [[ -n "$current" ]] && [[ -d "$current" ]]; then
    return 0
  fi

  if [[ -n "$current" ]]; then
    warn "browse_root is configured but the directory does not exist: $current"
  else
    log "browse_root is not set in $yaml"
    printf '  The browse root lets the mobile app navigate your filesystem.\n'
    printf '  Set it to any directory you want to expose (e.g. ~/Desktop/dev).\n'
  fi

  if [[ ! -t 0 ]]; then
    err "No interactive terminal. Add 'browse_root: /your/path' to $yaml and re-run."
    exit 1
  fi

  local input
  while true; do
    printf '  Enter browse root path: '
    read -r input
    input="${input/#\~/$HOME}"
    [[ -z "$input" ]] && { warn "Path cannot be empty."; continue; }
    if [[ ! -d "$input" ]]; then
      warn "Directory does not exist: $input"
      printf '  Create it? [y/N] '
      local yn; read -r yn
      [[ "${yn,,}" != "y" ]] && continue
      mkdir -p "$input"
    fi
    break
  done

  local tmp
  tmp="$(mktemp)"
  if [[ -f "$yaml" ]] && grep -q '^browse_root:' "$yaml"; then
    awk -v root="$input" '/^browse_root:/ {print "browse_root: " root; next} {print}' "$yaml" > "$tmp"
    mv "$tmp" "$yaml"
  elif [[ -f "$yaml" ]]; then
    printf 'browse_root: %s\n' "$input" >> "$yaml"
    rm -f "$tmp"
  else
    printf 'browse_root: %s\n' "$input" > "$yaml"
    chmod 600 "$yaml"
    rm -f "$tmp"
  fi
  ok "browse_root set to: $input"
}

# Ask once whether interrupted sessions should be resumed automatically at boot
# (persistence plan Phase 7b).
#
# The streamer asks this itself on a first interactive `serve`, which covers the
# npm and Homebrew installs. This path can ask too — deploy.sh already prompts
# for the shim and PATH — so it writes the answer BEFORE first boot and `serve`
# then finds the key present and stays silent.
#
# Only ever asked when the key is absent. Present-and-false is a real answer,
# and a redeploy must not re-litigate it. No TTY means no question and no write:
# the key stays absent, the streamer logs its discoverability line, and the
# effective behaviour is the same `false` it would have been.
cmd_ask_auto_resume() {
  [[ -n "$(read_yaml_key auto_resume_on_boot)" ]] && return 0
  [[ -t 0 ]] || return 0

  printf '\nResume interrupted sessions automatically when the streamer starts?\n'
  printf '  [n] No — show them in the list and let me tap to resume (default)\n'
  printf '  [y] Yes — re-attach them automatically on boot\n\n'
  printf 'Note: yes means agents can start without you present, including after a reboot.\n'
  printf 'Choice [y/N]: '
  local ans; read -r ans
  if [[ "${ans,,}" == "y" || "${ans,,}" == "yes" ]]; then
    write_yaml_key auto_resume_on_boot true
    ok "auto_resume_on_boot: true"
  else
    write_yaml_key auto_resume_on_boot false
    ok "auto_resume_on_boot: false"
  fi
}

# Realign better-sqlite3's prebuilt native binary with whatever Node `bash`
# resolves to at deploy time. Necessary because `bash scripts/deploy.sh` runs
# in a sub-shell that doesn't load nvm's lazy-init function — `node` falls
# through PATH to (e.g.) homebrew node, which can be a different major than
# the Node that last ran `npm install`. The ABI mismatch only surfaces inside
# vitest worker forks, so the deploy's `npm test` gate fails while standalone
# `npm test` from an interactive shell passes — confusing the diagnosis.
#
# Detection: instantiate a Database under the active Node. `require()` alone
# only loads JS — the binding (and its NODE_MODULE_VERSION check) doesn't
# resolve until something actually constructs a Database. If that throws,
# rebuild.
# `prebuild-install` will fetch a binary matching the active Node's ABI.
# `config.gypi`'s `node_module_version` is NOT a reliable signal — it reflects
# the last from-source `node-gyp rebuild`, not the currently-installed
# prebuild, so a fresh prebuild leaves it stale.
# Cheap when already aligned (~0.5s); ~10s when an actual rebuild happens.
ensure_native_modules_match_node() {
  [[ ! -d "$REPO_ROOT/node_modules/better-sqlite3" ]] && return 0  # deps not installed; lint/test will surface that
  if ! node -e "new (require('better-sqlite3'))(':memory:').close()" >/dev/null 2>&1; then
    log "better-sqlite3 native binary does not load under active Node — rebuilding"
    npm rebuild better-sqlite3 --silent
    if ! node -e "new (require('better-sqlite3'))(':memory:').close()" >/dev/null 2>&1; then
      err "better-sqlite3 still fails to load after rebuild — manual fix needed (try: rm -rf node_modules && npm install)"
      exit 1
    fi
  fi
}

# Bring the vendor/menubar checkout to the commit HEAD pins when it is merely
# behind it. A `git pull` that bumps the pointer leaves the checkout at the old
# commit, which git reports as a modified tree: a plain deploy refused it as
# dirty and a forced one stamped the release `<sha>-dirty-<ts>`, with nothing
# actually changed.
#
# Only a clean checkout whose HEAD is an ancestor of the pinned commit is
# moved. Local edits, or a HEAD ahead of or diverged from the pin, mean someone
# is working in the submodule; that is left alone and the dirty check below
# reports it as before.
sync_menubar_submodule() {
  local sub="$REPO_ROOT/vendor/menubar" pinned head
  [[ -e "$sub/.git" ]] || return 0
  pinned="$(git -C "$REPO_ROOT" rev-parse -q --verify HEAD:vendor/menubar 2>/dev/null)" || return 0
  head="$(git -C "$sub" rev-parse HEAD 2>/dev/null)" || return 0
  [[ "$head" != "$pinned" ]] || return 0
  [[ -z "$(git -C "$sub" status --porcelain 2>/dev/null)" ]] || return 0
  git -C "$sub" cat-file -e "$pinned^{commit}" 2>/dev/null || git -C "$sub" fetch -q origin 2>/dev/null || true
  git -C "$sub" merge-base --is-ancestor "$head" "$pinned" 2>/dev/null || return 0
  log "syncing vendor/menubar checkout to the pinned commit ${pinned:0:8}"
  git -C "$REPO_ROOT" submodule update --init vendor/menubar >/dev/null 2>&1 \
    || warn "could not sync vendor/menubar to ${pinned:0:8}"
}

cmd_predeploy_check() {
  local force="${1:-}"
  cd "$REPO_ROOT"
  sync_menubar_submodule || true
  local branch dirty
  branch="$(git rev-parse --abbrev-ref HEAD)"
  dirty=""
  [[ -n "$(git diff --name-only HEAD)" ]] && dirty="dirty"

  if [[ "$force" == "--force" ]]; then
    [[ "$branch" != "main" ]] && warn "branch is '$branch', forcing"
    [[ -n "$dirty" ]] && warn "working tree is dirty, forcing"
    check_active_sessions "$force"
    return 0
  fi

  if [[ "$branch" != "main" ]]; then
    err "not on main (current: $branch). Re-run with npm run deploy:force to override."
    exit 1
  fi
  if [[ -n "$dirty" ]]; then
    err "working tree is dirty. Commit/stash, or re-run with npm run deploy:force."
    exit 1
  fi
  check_active_sessions "$force"
}

# Refuse to redeploy while users have live in-process PTY sessions: a restart
# kills every Claude child mid-turn, leaving JSONLs truncated and mobile clients
# holding stale cached state. Probes the running streamer's session list and
# counts entries with `ptyAttached: true` (managed/live PTYs only — ignores
# discovered processes and idle JSONL stubs). Unreachable server → proceed-OK
# (no live PTYs to harm). Sessions held by the pty-host survive the restart, so
# when /api/info reports `ptyHost: true` they do not block; an older server
# without the field, or a run that fell back to in-process PTYs, still does.
check_active_sessions() {
  local force="${1:-}"
  local yaml="$INSTALL_DIR/server.yaml"
  [[ -f "$yaml" ]] || return 0

  local api_key
  api_key="$(awk '/^api_key:/ {print $2; exit}' "$yaml" 2>/dev/null)"
  [[ -n "$api_key" ]] || return 0

  local sessions_json count
  sessions_json="$(curl -fsS --max-time 2 \
    -H "Authorization: Bearer $api_key" \
    "http://localhost:$PORT/api/sessions" 2>/dev/null || true)"
  [[ -n "$sessions_json" ]] || return 0

  # Count occurrences of `"ptyAttached":true`. Whitespace in JSON is variable
  # but the streamer's serializer emits no spaces around the colon. `|| true`
  # swallows grep's exit 1 when there are no matches (pipefail would otherwise
  # propagate it and `set -e` would abort the script).
  count="$(printf '%s' "$sessions_json" | { grep -o '"ptyAttached":true' || true; } | wc -l | tr -d ' ')"
  [[ "$count" =~ ^[0-9]+$ ]] || return 0
  # Plain `(( count == 0 ))` returns exit 1 under set -e when the comparison is
  # false. The `if` form contains the non-zero exit.
  if (( count == 0 )); then
    return 0
  fi

  local info_json
  info_json="$(curl -fsS --max-time 2 \
    -H "Authorization: Bearer $api_key" \
    "http://localhost:$PORT/api/info" 2>/dev/null || true)"
  if [[ "$info_json" == *'"ptyHost":true'* ]]; then
    ok "$count live session(s) are held by the pty-host and survive the restart; they keep running the old build until they end (scripts/deploy-restart-host.sh replaces the host)"
    return 0
  fi

  if [[ "$force" == "--force" ]]; then
    warn "$count active PTY session(s) will be killed by restart, forcing"
    return 0
  fi
  err "$count live PTY session(s) — the restart ends every one, cutting off any turn in progress."
  err "Wait for them to finish, end them from the app (session menu → End session → Terminate), or re-run with npm run deploy:force."
  if [[ "$(read_yaml_key auto_resume_on_boot)" == "true" ]]; then
    err "If you force it: auto_resume_on_boot is on in server.yaml, so the streamer re-attaches recently interrupted sessions by itself after the restart. A turn that was cut off is not replayed."
  else
    err "If you force it: auto_resume_on_boot is off in server.yaml, so nothing restarts by itself. Each session stays in the list as resumable, history intact, until you resume it by hand."
  fi
  # Branch and dirty-tree checks have already passed here, so continuing is
  # exactly what deploy:force would do. No TTY → no question, refuse as before.
  [[ -t 0 ]] || exit 1
  printf '\nDeploy anyway, as npm run deploy:force would, and end the %s session(s) above? [y/N]: ' "$count"
  local ans; read -r ans
  if [[ "${ans,,}" == "y" || "${ans,,}" == "yes" ]]; then
    warn "$count live PTY session(s) will be ended by the restart, continuing"
    return 0
  fi
  exit 1
}

# Write the nightly restart job plist. Runs `launchctl kickstart -k` at 4 AM
# daily to reclaim V8 heap (Node never voluntarily shrinks — after days of
# running sessions, Threadbase can grow from ~150 MB to ~900 MB+).
write_nightly_restart_plist() {
  local plist_path="$1"
  local logs_dir="$INSTALL_DIR/logs"
  local user_id
  user_id="$(id -u)"

  cat > "$plist_path" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$NIGHTLY_RESTART_LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/launchctl</string>
    <string>kickstart</string>
    <string>-k</string>
    <string>gui/$user_id/$LAUNCHD_LABEL</string>
  </array>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key>
    <integer>4</integer>
    <key>Minute</key>
    <integer>0</integer>
  </dict>
  <key>StandardOutPath</key>
  <string>$logs_dir/nightly-restart-stdout.log</string>
  <key>StandardErrorPath</key>
  <string>$logs_dir/nightly-restart-stderr.log</string>
</dict>
</plist>
PLIST
}

install_nightly_restart_job() {
  local plist_path="$HOME/Library/LaunchAgents/$NIGHTLY_RESTART_LABEL.plist"
  local logs_dir="$INSTALL_DIR/logs"
  mkdir -p "$logs_dir" "$(dirname "$plist_path")"

  log "writing nightly restart plist → $plist_path"
  write_nightly_restart_plist "$plist_path"

  launchctl bootout "gui/$(id -u)/$NIGHTLY_RESTART_LABEL" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$plist_path"

  ok "nightly restart job installed (runs daily at 4 AM)"
}

uninstall_nightly_restart_job() {
  local plist_path="$HOME/Library/LaunchAgents/$NIGHTLY_RESTART_LABEL.plist"
  if [[ -f "$plist_path" ]]; then
    log "removing nightly restart job"
    launchctl bootout "gui/$(id -u)/$NIGHTLY_RESTART_LABEL" 2>/dev/null || true
    rm -f "$plist_path"
    ok "nightly restart job removed"
  fi
}

# Shared plist writer. Always emits an EnvironmentVariables block with PATH +
# HOME — without it, launchd inherits PATH=/usr/bin:/bin:/usr/sbin:/sbin and
# node-pty's execvp("claude", …) fails with ENOENT. See troubleshooting.md
# entry "Mobile app shows session as Idle 0s 0 prompts immediately after
# start/resume" for the symptom.
# The explicit PATH below replaces that default, so it must carry /usr/sbin
# itself: process discovery needs lsof, which lives there on macOS.
write_plist() {
  local plist_path="$1" node_bin="$2" run_at_load="$3"
  local logs_dir="$INSTALL_DIR/logs"
  local shim_path="$INSTALL_DIR/launchd-entry.cjs"
  local node_bin_dir
  node_bin_dir="$(dirname "$node_bin")"

  cat > "$plist_path" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LAUNCHD_LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$node_bin</string>
    <string>$shim_path</string>
    <string>serve</string>
    <string>--port</string>
    <string>$PORT</string>
    <string>--verbose</string>
    <string>--prod</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>$node_bin_dir:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>HOME</key>
    <string>$HOME</string>
  </dict>
  <key>RunAtLoad</key>
  <$run_at_load/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>SoftResourceLimits</key>
  <dict>
    <key>NumberOfFiles</key>
    <integer>65536</integer>
  </dict>
  <key>StandardOutPath</key>
  <string>$logs_dir/stdout.log</string>
  <key>StandardErrorPath</key>
  <string>$logs_dir/stderr.log</string>
</dict>
</plist>
PLIST
}

cmd_setup() {
  local plist_path="$HOME/Library/LaunchAgents/$LAUNCHD_LABEL.plist"
  local logs_dir="$INSTALL_DIR/logs"
  local node_bin
  node_bin="$(command -v node)" || { err "node not found in PATH"; exit 1; }

  mkdir -p "$logs_dir" "$(dirname "$plist_path")"

  local run_at_load="true"
  if [[ -t 0 ]]; then
    printf '\n  Launch server automatically at login? [Y/n] '
    local yn; read -r yn
    [[ "${yn,,}" == "n" ]] && run_at_load="false"
  fi

  log "writing launchd plist → $plist_path"
  write_plist "$plist_path" "$node_bin" "$run_at_load"

  uninstall_nightly_restart_job
  launchctl bootout "gui/$(id -u)/$LAUNCHD_LABEL" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$plist_path"

  if [[ "$run_at_load" == "true" ]]; then
    ok "auto-startup at login: enabled"
  else
    ok "auto-startup at login: disabled — run 'launchctl start $LAUNCHD_LABEL' to start manually"
  fi
}

# Self-heal: existing plists from before the EnvironmentVariables fix are
# missing PATH, so claude isn't on the launchd-inherited PATH and every
# session-start dies with ENOENT in milliseconds. Rewrite + re-bootstrap in
# place when we detect the stale shape.
ensure_plist_healthy() {
  local plist_path="$HOME/Library/LaunchAgents/$LAUNCHD_LABEL.plist"
  [[ -f "$plist_path" ]] || return 0

  local needs_rewrite="false"

  if ! grep -q "EnvironmentVariables" "$plist_path"; then
    warn "plist is missing EnvironmentVariables block — claude won't be on launchd's PATH"
    needs_rewrite="true"
  fi

  # New: detect old layout that points at cli.js directly (no shim).
  if grep -q "<string>$ACTIVE_LINK</string>" "$plist_path"; then
    warn "plist still points at cli.js directly (no shim) — rewriting to use launchd-entry.cjs"
    needs_rewrite="true"
  fi

  # New: detect a plist written before SoftResourceLimits. launchd hands new
  # jobs a 256 soft fd limit and node does not raise its own, so a machine that
  # applies that default hits EMFILE at ~249 fds — well under the ~1 fd per
  # conversation transcript the watcher holds.
  if ! grep -q "SoftResourceLimits" "$plist_path"; then
    warn "plist is missing SoftResourceLimits — the server can hit EMFILE once the conversation corpus grows"
    needs_rewrite="true"
  elif grep -A8 '<key>SoftResourceLimits</key>' "$plist_path" | grep -q '<integer>16384</integer>'; then
    warn "plist SoftResourceLimits is still 16384 — rewriting to 65536"
    needs_rewrite="true"
  fi

  # New: detect bare-bool KeepAlive (pre-shim era).
  if awk '/<key>KeepAlive<\/key>/{getline; print}' "$plist_path" | grep -q "<true/>\|<false/>"; then
    warn "plist uses bare-bool KeepAlive — rewriting to dict form (SuccessfulExit=false)"
    needs_rewrite="true"
  fi

  [[ "$needs_rewrite" != "true" ]] && return 0

  warn "rewriting $plist_path and re-bootstrapping"
  local node_bin
  node_bin="$(command -v node)" || { err "node not found in PATH"; exit 1; }

  local run_at_load="true"
  if grep -q "<key>RunAtLoad</key>" "$plist_path" \
     && awk '/<key>RunAtLoad<\/key>/{getline; print}' "$plist_path" | grep -q "<false/>"; then
    run_at_load="false"
  fi

  cp "$plist_path" "$plist_path.bak.$(date +%s)" 2>/dev/null || true
  write_plist "$plist_path" "$node_bin" "$run_at_load"
  launchctl bootout "gui/$(id -u)/$LAUNCHD_LABEL" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$plist_path"
  ok "plist healed (backup at $plist_path.bak.*)"
}

# Best-effort: warn if launchd's cached plist path differs from the canonical
# ~/Library/LaunchAgents path, which means a stale bootstrap is in effect and
# any plist edits will be silently ignored until the next bootout/bootstrap.
check_launchd_path_drift() {
  local canonical="$HOME/Library/LaunchAgents/$LAUNCHD_LABEL.plist"
  local cached
  cached="$(launchctl print "gui/$(id -u)/$LAUNCHD_LABEL" 2>/dev/null \
            | awk -F' = ' '/^[[:space:]]*path =/ {print $2; exit}')"
  if [[ -n "$cached" ]] && [[ "$cached" != "$canonical" ]]; then
    warn "launchd cached plist path differs from canonical:"
    warn "  cached    = $cached"
    warn "  canonical = $canonical"
    warn "  fix: launchctl bootout gui/$(id -u)/$LAUNCHD_LABEL && \\"
    warn "       launchctl bootstrap gui/$(id -u) $canonical"
  fi
}

# Best-effort: report PID + start time for the currently-loaded service so the
# user can verify that the post-kickstart process is actually fresh.
print_service_pid_info() {
  local label="$1" prefix="${2:-}"
  local pid
  pid="$(launchctl list 2>/dev/null | awk -v l="$LAUNCHD_LABEL" '$3==l {print $1}')"
  if [[ "$pid" =~ ^[0-9]+$ ]] && (( pid > 0 )); then
    local started
    started="$(ps -o lstart= -p "$pid" 2>/dev/null | sed 's/^[[:space:]]*//')"
    printf '  %s pid=%s started=%s\n' "$prefix" "$pid" "${started:-?}"
  fi
}

cmd_kickstart() {
  if ! launchctl list "$LAUNCHD_LABEL" >/dev/null 2>&1; then
    warn "$LAUNCHD_LABEL not loaded — run 'scripts/deploy.sh setup' to initialize the service"
    return 0
  fi
  check_launchd_path_drift
  print_service_pid_info "$LAUNCHD_LABEL" "before kickstart:"
  launchctl kickstart -k "gui/$(id -u)/$LAUNCHD_LABEL"
}

# PIDs currently listening on $PORT (space-separated), or empty.
port_listener_pids() {
  lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t 2>/dev/null | tr '\n' ' ' | sed 's/[[:space:]]*$//'
}

# True when $1 looks like a threadbase streamer / launchd-entry process.
is_threadbase_listener() {
  local pid="$1"
  local cmd
  cmd="$(ps -p "$pid" -o command= 2>/dev/null || true)"
  [[ -z "$cmd" ]] && return 1
  [[ "$cmd" == *"$INSTALL_DIR"* ]] \
    || [[ "$cmd" == *"threadbase"* ]] \
    || [[ "$cmd" == *"/cli."*".cjs"* ]] \
    || [[ "$cmd" == *"launchd-entry"* ]]
}

# Kill threadbase listeners holding $PORT (orphans from a raced kickstart).
# Returns 0 if the port is free (or was freed); 1 if a non-threadbase process holds it.
cmd_free_stale_port() {
  local pids pid cmd waited=0
  pids="$(port_listener_pids)"
  [[ -n "$pids" ]] || { debug "cmd_free_stale_port: port $PORT has no listeners"; return 0; }
  debug "cmd_free_stale_port: port $PORT held by pid(s): $(printf '%s ' $pids)"

  for pid in $pids; do
    if ! is_threadbase_listener "$pid"; then
      cmd="$(ps -p "$pid" -o command= 2>/dev/null || echo "?")"
      warn "port $PORT held by non-threadbase pid=$pid ($cmd) — not killing"
      return 1
    fi
    cmd="$(ps -p "$pid" -o command= 2>/dev/null || echo "?")"
    warn "port $PORT held by stale threadbase pid=$pid — killing"
    warn "  $cmd"
    kill "$pid" 2>/dev/null || true
  done

  # Wait briefly for the kernel to release the socket.
  while (( waited < 20 )); do
    pids="$(port_listener_pids)"
    [[ -z "$pids" ]] && return 0
    # Re-signal anything still alive.
    for pid in $pids; do
      if is_threadbase_listener "$pid"; then
        kill -9 "$pid" 2>/dev/null || true
      else
        return 1
      fi
    done
    sleep 0.25
    waited=$((waited + 1))
  done

  pids="$(port_listener_pids)"
  [[ -z "$pids" ]]
}

stderr_shows_eaddrinuse() {
  local stderr_log
  stderr_log="$(streamer_stderr_log)"
  [[ -s "$stderr_log" ]] || return 1
  tail -n 40 "$stderr_log" 2>/dev/null | grep -q "EADDRINUSE"
}

# Kickstart + healthcheck, with one automatic recovery when a raced/orphaned
# streamer still holds $PORT (EADDRINUSE). Matches the manual recovery:
#   kill <listener>; launchctl kickstart -k ...; curl /healthz
cmd_kickstart_and_healthcheck() {
  cmd_kickstart
  if cmd_healthcheck; then
    return 0
  fi

  if ! stderr_shows_eaddrinuse; then
    return 1
  fi

  warn "detected EADDRINUSE on port $PORT — clearing stale listener and retrying once"
  if ! cmd_free_stale_port; then
    err "could not free port $PORT; resolve the listener manually and re-run deploy"
    return 1
  fi
  sleep 0.5
  cmd_kickstart
  cmd_healthcheck
}

# Locate the streamer's stderr log. The plist writes to $INSTALL_DIR/logs/stderr.log;
# /tmp/threadbase.err is a legacy fallback for older plist layouts.
streamer_stderr_log() {
  local primary="$INSTALL_DIR/logs/stderr.log"
  if [[ -s "$primary" ]]; then
    printf '%s' "$primary"
  elif [[ -s /tmp/threadbase.err ]]; then
    printf '%s' /tmp/threadbase.err
  else
    printf '%s' "$primary"
  fi
}

# Surface non-fatal startup warnings the server logs but doesn't propagate to /healthz.
# Currently checks for the better-sqlite3 ABI mismatch that disables ConversationCache
# silently after a Node major upgrade.
report_startup_warnings() {
  local stderr_log
  stderr_log="$(streamer_stderr_log)"
  [[ -s "$stderr_log" ]] || return 0
  if tail -n 200 "$stderr_log" 2>/dev/null | grep -q "ERR_DLOPEN_FAILED"; then
    warn "ConversationCache native module ABI mismatch detected in $stderr_log"
    warn "  cache disabled — server runs fine, mobile session list is unaccelerated"
    warn "  fix: cd $RELEASES_DIR && npm rebuild better-sqlite3 && \\"
    warn "       launchctl kickstart -k gui/$(id -u)/$LAUNCHD_LABEL"
  fi
}

cmd_healthcheck() {
  # Expected version = the just-activated stamp in version.txt. Asserting the
  # served /healthz version against it catches a stale process still bound to
  # the port (answering with the OLD version) instead of reporting a healthy
  # deploy. The old process can briefly answer before the new one binds, so a
  # mismatch is retried until the deadline rather than failed on first sight.
  local expected=""
  if [[ -f "$INSTALL_DIR/version.txt" ]]; then
    expected="$(tr -d '[:space:]' < "$INSTALL_DIR/version.txt")"
  fi
  local deadline=$((SECONDS + 15))
  local last_status="" last_failure="server did not respond"
  while (( SECONDS < deadline )); do
    if last_status="$(curl -fsS --max-time 2 "$HEALTH_URL" 2>/dev/null)"; then
      local served
      served="$(printf '%s' "$last_status" | sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')"
      if [[ -z "$expected" || "$served" == "$expected" ]]; then
        ok "healthcheck passed: $last_status"
        print_service_pid_info "$LAUNCHD_LABEL" "after kickstart: "
        report_startup_warnings
        return 0
      fi
      last_failure="version mismatch: served '$served', expected '$expected' (stale process on port $PORT?)"
    fi
    sleep 0.5
  done
  err "healthcheck failed after 15s ($HEALTH_URL): $last_failure"
  warn "last 20 lines of stderr log:"
  tail -n 20 "$(streamer_stderr_log)" 2>/dev/null || true
  return 1
}

cmd_status() {
  printf '\033[1mActive release:\033[0m\n'
  if [[ -L "$ACTIVE_LINK" ]]; then
    local target
    target="$(readlink "$ACTIVE_LINK")"
    printf '  %s -> %s\n' "$ACTIVE_LINK" "$target"
  elif [[ -e "$ACTIVE_LINK" ]]; then
    printf '  %s (regular file, %s)\n' "$ACTIVE_LINK" "$(stat -f '%Sm %z' "$ACTIVE_LINK" 2>/dev/null || stat -c '%y %s' "$ACTIVE_LINK")"
  else
    printf '  (none)\n'
  fi

  printf '\n\033[1mService:\033[0m\n'
  local row
  if row="$(launchctl list | awk -v l="$LAUNCHD_LABEL" '$3==l {print}')" && [[ -n "$row" ]]; then
    local pid status
    pid="$(awk '{print $1}' <<<"$row")"
    status="$(awk '{print $2}' <<<"$row")"
    printf '  label=%s pid=%s last_exit=%s\n' "$LAUNCHD_LABEL" "$pid" "$status"
    if [[ "$pid" =~ ^[0-9]+$ ]] && [[ "$pid" != "-" ]] && [[ "$pid" -gt 0 ]]; then
      ps -p "$pid" -o pid,etime,command 2>/dev/null | tail -n +1
    fi
  else
    printf '  not loaded\n'
  fi

  printf '\n\033[1mRecent releases:\033[0m\n'
  if [[ -d "$RELEASES_DIR" ]]; then
    ls -lt "$RELEASES_DIR"/cli.*.cjs "$RELEASES_DIR"/cli.*/cli.cjs 2>/dev/null | head -n "$KEEP_RELEASES" | awk '{print "  " $0}' || true
  else
    printf '  (no releases dir yet)\n'
  fi

  if [[ -f "$HISTORY_FILE" ]]; then
    printf '\n\033[1mActivation history (latest 5):\033[0m\n'
    tail -n 5 "$HISTORY_FILE" | awk '{print "  " $0}'
  fi
}

cmd_rollback() {
  if [[ ! -f "$HISTORY_FILE" ]]; then
    err "no history file at $HISTORY_FILE — nothing to roll back to"
    exit 1
  fi
  local prev
  # Find the most recent activation that is NOT the currently-active one.
  local current_target=""
  [[ -L "$ACTIVE_LINK" ]] && current_target="$(readlink "$ACTIVE_LINK")"
  prev="$(awk -v cur="$current_target" '$2 != cur {last=$2} END {print last}' "$HISTORY_FILE")"
  if [[ -z "$prev" ]]; then
    err "no prior release found in history (current: $current_target)"
    exit 1
  fi
  if [[ ! -f "$INSTALL_DIR/$prev" ]]; then
    err "previous release file missing: $INSTALL_DIR/$prev"
    exit 1
  fi
  log "rolling back to $prev"
  activate_release "$prev"
  log "kickstarting $LAUNCHD_LABEL"
  cmd_kickstart_and_healthcheck
}

# Atomically replace $ACTIVE_LINK with a symlink to $1 (relative to $INSTALL_DIR).
# Also installs the matching version.txt next to the symlink so the running
# CLI's getVersion() reports the activated build (not the previously activated
# one). The sidecar is written per-release by cmd_deploy below.
activate_release() {
  local rel_path="$1"
  debug "activate_release: pointing $INSTALL_DIR/cli.js -> $rel_path"
  ( cd "$INSTALL_DIR" && ln -sf "$rel_path" cli.js.new && mv -f cli.js.new cli.js )
  local sidecar="$INSTALL_DIR/${rel_path}.version"
  if [[ -f "$sidecar" ]]; then
    cp "$sidecar" "$INSTALL_DIR/version.txt"
    debug "activate_release: version.txt <- $(tr -d '[:space:]' < "$INSTALL_DIR/version.txt") (from sidecar)"
  else
    # Rolling back to a release that pre-dates version.txt stamping. Drop a
    # placeholder so the CLI doesn't fall back to package.json (which may now
    # report a newer version after a subsequent deploy bumped it).
    printf 'unknown+%s\n' "${rel_path##*/}" > "$INSTALL_DIR/version.txt"
  fi
  printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$rel_path" >> "$HISTORY_FILE"
}

# Update the installed menubar app when the version this checkout pins is
# newer than the one in /Applications. Installs the published, notarized
# universal .dmg — never a local build — and relaunches the app.
#
# The pinned version is read from the recorded submodule pointer
# (HEAD:vendor/menubar), not from the submodule checkout: a `git pull` that
# bumps the pointer leaves the checkout at the old commit, so the checkout
# would report the version we already have.
#
# Does nothing when the app is not installed (deploy never puts it on a machine
# that did not have it), when the versions match, or when the installed app is
# newer (never downgrades). Nothing is touched until the download has passed
# the version, codesign, Gatekeeper and signing-team checks. Returns non-zero on a failed
# update; callers treat that as a warning, the old app stays in place.
MENUBAR_REPO="RonenMars/threadbase-menubar"
MENUBAR_APP_NAME="Threadbase Menubar.app"
MENUBAR_RELEASES_DIR="$RELEASES_DIR/menubar"
MENUBAR_KEEP_DMGS=2

menubar_team_id() { codesign -dv "$1" 2>&1 | awk -F= '/^TeamIdentifier=/{print $2}'; }

ensure_menubar_current() {
  local sub="$REPO_ROOT/vendor/menubar"
  local sha pinned installed target="" dir
  sha="$(git -C "$REPO_ROOT" rev-parse -q --verify HEAD:vendor/menubar 2>/dev/null)" || true
  # An uninitialised submodule is an empty directory, where `git -C` would
  # silently answer for the parent repository instead.
  if [[ -z "$sha" || ! -e "$sub/.git" ]]; then
    log "menubar: vendor/menubar is not initialised — skipping"
    return 0
  fi
  git -C "$sub" cat-file -e "$sha^{commit}" 2>/dev/null || git -C "$sub" fetch -q origin 2>/dev/null || true
  pinned="$(git -C "$sub" show "$sha:package.json" 2>/dev/null \
    | node -p 'JSON.parse(require("fs").readFileSync(0,"utf8")).version' 2>/dev/null)" || true
  if [[ -z "$pinned" ]]; then
    warn "menubar: cannot read the pinned version at $sha"
    return 1
  fi

  for dir in /Applications "$HOME/Applications"; do
    if [[ -d "$dir/$MENUBAR_APP_NAME" ]]; then target="$dir/$MENUBAR_APP_NAME"; break; fi
  done
  if [[ -z "$target" ]]; then
    log "menubar: not installed — skipping (install it once from https://github.com/$MENUBAR_REPO/releases)"
    return 0
  fi
  installed="$(defaults read "$target/Contents/Info" CFBundleShortVersionString 2>/dev/null)" || true
  if [[ -z "$installed" ]]; then
    warn "menubar: cannot read the installed version of $target"
    return 1
  fi

  log "menubar: installed $installed, pinned $pinned"
  local newer
  newer="$(node -e '
    try {
      const semver = require("'"$REPO_ROOT"'/node_modules/semver");
      process.stdout.write(semver.gt(process.argv[1], process.argv[2]) ? "1" : "0");
    } catch { process.stdout.write("?"); }
  ' "$pinned" "$installed" 2>/dev/null)" || true
  if [[ "$newer" == "0" ]]; then
    if [[ "$installed" == "$pinned" ]]; then
      ok "menubar is up to date ($installed)"
    else
      log "menubar: keeping installed $installed (pinned $pinned is not newer)"
    fi
    return 0
  fi
  if [[ "$newer" != "1" ]]; then
    warn "menubar: cannot compare versions $installed and $pinned"
    return 1
  fi

  # Gatekeeper accepts any notarized Developer ID app, so on its own it would
  # let a swapped release asset signed by someone else through. Require the
  # same signing team as the app already installed — an identity the user
  # chose once, with no team id written into this public script.
  local team
  team="$(menubar_team_id "$target")"
  if [[ -z "$team" || "$team" == "not set" ]]; then
    warn "menubar: the installed app has no signing team (local build?) — not replacing it; install v$pinned from the release .dmg to update"
    return 1
  fi

  local asset="Threadbase.Menubar-$pinned-universal.dmg"
  local dmg="$MENUBAR_RELEASES_DIR/$asset"
  local url="https://github.com/$MENUBAR_REPO/releases/download/v$pinned/$asset"
  mkdir -p "$MENUBAR_RELEASES_DIR"
  if [[ ! -f "$dmg" ]]; then
    log "menubar: downloading v$pinned"
    if ! curl -fsSL --connect-timeout 10 --max-time 300 -o "$dmg.part" "$url"; then
      rm -f "$dmg.part"
      warn "menubar: could not download $url — keeping $installed"
      return 1
    fi
    mv "$dmg.part" "$dmg"
  fi

  local mount_point src dmg_ver
  mount_point="$(hdiutil attach -nobrowse -readonly "$dmg" 2>/dev/null \
    | awk -F'\t' '/\/Volumes\//{print $NF; exit}')" || true
  src="$mount_point/$MENUBAR_APP_NAME"
  dmg_ver=""
  [[ -n "$mount_point" ]] && dmg_ver="$(defaults read "$src/Contents/Info" CFBundleShortVersionString 2>/dev/null)" || true
  if [[ "$dmg_ver" != "$pinned" ]] \
    || ! codesign --verify --deep --strict "$src" 2>/dev/null \
    || ! spctl -a "$src" 2>/dev/null \
    || [[ "$(menubar_team_id "$src")" != "$team" ]]; then
    [[ -n "$mount_point" ]] && hdiutil detach "$mount_point" -quiet 2>/dev/null || true
    rm -f "$dmg"
    warn "menubar: the v$pinned download failed its version/signature/signing-team check — keeping $installed"
    return 1
  fi

  # Match on the bundle's own executable path, so a dev copy run from
  # vendor/menubar (or anything else with "Threadbase Menubar" in its argv) is
  # left alone.
  local bin="$target/Contents/MacOS/" i
  if pgrep -f "$bin" >/dev/null 2>&1; then
    log "menubar: quitting $installed"
    osascript -e 'tell application "Threadbase Menubar" to quit' >/dev/null 2>&1 || true
    for i in 1 2 3 4 5 6 7 8 9 10; do
      pgrep -f "$bin" >/dev/null 2>&1 || break
      sleep 0.5
    done
    pkill -f "$bin" 2>/dev/null || true
  fi

  local previous="$MENUBAR_RELEASES_DIR/previous.app"
  rm -rf "$previous"
  if ! mv "$target" "$previous" || ! ditto "$src" "$target"; then
    if [[ -d "$previous" ]]; then rm -rf "$target"; mv "$previous" "$target"; fi
    hdiutil detach "$mount_point" -quiet 2>/dev/null || true
    open "$target" 2>/dev/null || true
    warn "menubar: install failed — restored $installed"
    return 1
  fi
  hdiutil detach "$mount_point" -quiet 2>/dev/null || true

  # Refresh LaunchServices and launch by path, not `open -a`, which can pick a
  # stale registration of another copy (docs/troubleshooting.md).
  /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister \
    -f "$target" >/dev/null 2>&1 || true
  open "$target" 2>/dev/null || true
  for i in 1 2 3 4 5 6 7 8 9 10; do
    pgrep -f "$bin" >/dev/null 2>&1 && break
    sleep 0.5
  done
  if ! pgrep -f "$bin" >/dev/null 2>&1; then
    warn "menubar: installed v$pinned but it did not start — open \"$target\""
    return 1
  fi

  ls -t "$MENUBAR_RELEASES_DIR"/*.dmg 2>/dev/null | tail -n +$((MENUBAR_KEEP_DMGS + 1)) | xargs -r rm -f || true
  ok "menubar updated: $installed → $pinned (previous kept at $previous)"
}

cmd_deploy() {
  local force="" clear_logs_flag=0 skip_tests=0
  for arg in "$@"; do
    case "$arg" in
      --force)                 force="--force" ;;
      --skip-tests)            skip_tests=1 ;;
      --clear-logs)            clear_logs_flag=1 ;;
      --install-shim=*)        export TB_INSTALL_SHIM="${arg#--install-shim=}" ;;
      --path-update=*)         export TB_PATH_UPDATE="${arg#--path-update=}" ;;
      *) err "unknown deploy flag: $arg"; exit 2 ;;
    esac
  done

  # Before anything else: this script runs in a subshell that does not load
  # nvm's lazy-init function, so its `node` is whatever the system provides —
  # not necessarily the pinned one your shell resolves. Building here under a
  # different major produces native binaries the service cannot load, and the
  # rebuild that "fixes" it breaks the other side. Fail with both versions
  # named rather than three steps later on a dlopen error.
  node "$REPO_ROOT/scripts/check-node-version.mjs" || exit 1

  cmd_version_check
  cmd_predeploy_check "$force"
  cmd_check_browse_root
  cmd_ask_auto_resume

  cd "$REPO_ROOT"
  ensure_native_modules_match_node

  # The MCP end-to-end tests launch dist/cli.cjs.
  log "building"
  npm run build

  if [[ "$force" == "--force" || "$skip_tests" == 1 ]]; then
    warn "skipping lint + tests"
  else
    log "running lint + tests"
    npm run lint
    npm test
  fi

  local sha
  sha="$(git rev-parse --short HEAD)"
  [[ "$force" == "--force" ]] && [[ -n "$(git diff --name-only HEAD)" ]] && sha="${sha}-dirty-$(date -u +%Y%m%d%H%M%S)"
  mkdir -p "$RELEASES_DIR"
  # Never overwrite a running build or its loaded native dependencies.
  local release_dir
  release_dir="$(mktemp -d "$RELEASES_DIR/cli.${sha}.XXXXXX")"
  local rel_filename="${release_dir##*/}/cli.cjs"
  local rel_path="releases/${rel_filename}"
  log "stamping release: $rel_filename"
  cp dist/cli.cjs "$RELEASES_DIR/$rel_filename"
  chmod +x "$RELEASES_DIR/$rel_filename"

  # Sidecar that activate_release will copy to $INSTALL_DIR/version.txt. We write
  # it now (alongside the per-release cli.<sha>.cjs) rather than in
  # activate_release so rollbacks can use the historical version string instead
  # of the current package.json + sha.
  local pkg_version
  pkg_version="$(node -p 'require("./package.json").version')"
  printf '%s+%s\n' "$pkg_version" "$sha" > "$RELEASES_DIR/${rel_filename}.version"

  # Copy the launchd shim alongside the active cli.js. The plist always
  # references $INSTALL_DIR/launchd-entry.cjs (no per-release versioning —
  # the shim is small and only ever forwards to whatever cli.js the symlink
  # points at).
  log "installing launchd shim → $INSTALL_DIR/launchd-entry.cjs"
  cp "$REPO_ROOT/dist/launchd-entry.cjs" "$INSTALL_DIR/launchd-entry.cjs"
  chmod +x "$INSTALL_DIR/launchd-entry.cjs"
  # Copy migrations alongside the CLI so __dirname resolution works at runtime.
  # - migrations/         — SQLite cache (ConversationCache.open(); always required)
  # - runtime-migrations/ — SQLite session registry (RuntimeStore.open(); always required)
  # - pg-migrations/      — Postgres (loaded when THREADBASE_DATABASE_URL is set, but the
  #                         migration runner reads the dir at startup and crashes if absent)
  # This release directory is new, so no shared files need replacing.
  cp -r dist/migrations "$release_dir/migrations"
  cp -r dist/runtime-migrations "$release_dir/runtime-migrations"
  [ -d dist/pg-migrations ] && cp -r dist/pg-migrations "$release_dir/pg-migrations"

  # Native addons are external to the tsup bundle. Copy them and their transitive
  # deps so the deployed cli.js can resolve them without a full node_modules tree.
  mkdir -p "$release_dir/node_modules"
  for mod in node-pty better-sqlite3 bindings file-uri-to-path; do
    if [[ -d "node_modules/$mod" ]]; then
      cp -r "node_modules/$mod" "$release_dir/node_modules/$mod"
    fi
  done

  log "activating symlink"
  activate_release "$rel_path"

  if ! launchctl list "$LAUNCHD_LABEL" >/dev/null 2>&1; then
    log "service not registered — running first-time setup"
    cmd_setup
  else
    ensure_plist_healthy
  fi

  # Truncate logs in place only when --clear-logs is passed (opt-in — logs
  # are preserved by default so history isn't silently lost on every deploy).
  # Boot out first so no open writer holds an offset past the truncate; then
  # re-bootstrap and kickstart so fds reopen at 0. Truncating while the daemon
  # still holds StandardOut/ErrorPath creates sparse NUL-filled gaps.
  if (( clear_logs_flag )); then
    log "clearing logs (--clear-logs)"
    local plist_path="$HOME/Library/LaunchAgents/$LAUNCHD_LABEL.plist"
    if launchctl list "$LAUNCHD_LABEL" >/dev/null 2>&1; then
      launchctl bootout "gui/$(id -u)/$LAUNCHD_LABEL" 2>/dev/null || true
    fi
    : > "$INSTALL_DIR/logs/stdout.log" 2>/dev/null || true
    : > "$INSTALL_DIR/logs/stderr.log" 2>/dev/null || true
    if [[ -f "$plist_path" ]]; then
      launchctl bootstrap "gui/$(id -u)" "$plist_path" 2>/dev/null || true
    fi
  fi

  log "kickstarting $LAUNCHD_LABEL"
  cmd_kickstart_and_healthcheck

  # Prompt to install the nightly restart job on first deploy only, and only
  # in interactive shells. Re-deploys skip silently.
  local nightly_plist="$HOME/Library/LaunchAgents/$NIGHTLY_RESTART_LABEL.plist"
  if [[ ! -f "$nightly_plist" ]] && [[ -t 0 ]]; then
    printf '\n  Add a nightly restart job? Restarts Threadbase at 4 AM daily to reclaim memory (keeps it at ~150 MB instead of ~900 MB after days of use). [y/N] '
    read -r yn
    [[ "${yn,,}" == "y" ]] && install_nightly_restart_job
  fi

  log "pruning old builds (keeping $KEEP_RELEASES) and the updater's current/ and releases/<semver>/"
  prune_builds "$INSTALL_DIR" "$KEEP_RELEASES" || warn "build pruning skipped (deploy itself is OK)"
  warn_if_auto_update_enabled "$INSTALL_DIR"
  # A bundle's .version sidecar goes with it; this also sweeps ones orphaned by earlier deploys (#871).
  for sidecar in "$RELEASES_DIR"/cli.*.cjs.version; do
    [[ -e "${sidecar%.version}" ]] || rm -f -- "$sidecar"
  done

  # Install (or refresh) the global `threadbase-streamer` shim. Non-fatal:
  # deploy is already healthy at this point; only the convenience shim is at stake.
  install_global_shim "$ACTIVE_LINK" || warn "global shim install failed (deploy itself is OK)"

  ensure_menubar_current || warn "menubar was not updated (deploy itself is OK)"

  ok "deploy complete: $rel_filename"
}

case "${1:-deploy}" in
  setup)  cmd_setup ;;
  deploy)
    shift
    cmd_deploy "$@"
    ;;
  --force|--skip-tests|--install-shim=*|--path-update=*)
    cmd_deploy "$@"
    ;;
  "")
    cmd_deploy
    ;;
  rollback)     cmd_rollback ;;
  status)       cmd_status ;;
  healthcheck)  cmd_healthcheck ;;
  free-port)    cmd_free_stale_port ;;
  restart)      cmd_kickstart_and_healthcheck ;;
  menubar)      ensure_menubar_current || exit 1 ;;
  nightly-install)   install_nightly_restart_job ;;
  nightly-uninstall) uninstall_nightly_restart_job ;;
  *)
    err "unknown command: $1"
    echo "usage: $0 [deploy [--force|--skip-tests] | rollback | status | healthcheck | restart | free-port | menubar | nightly-install | nightly-uninstall]" >&2
    exit 2
    ;;
esac
