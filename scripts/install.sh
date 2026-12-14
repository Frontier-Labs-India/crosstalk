#!/usr/bin/env bash
# crosstalk one-line installer:
#   curl -fsSL https://hub.authcha.cloud/install.sh | bash -s -- <invite-code> <peer-name>
#   curl -fsSL https://hub.authcha.cloud/install.sh | CROSS_JOIN_CODE=<invite-code> bash -s -- <peer-name>   (the code stays off every command line)
#   curl -fsSL https://hub.authcha.cloud/install.sh | bash      (no code: local mode, see crossctl local)
# Safe to re-run. Never prints the peer token.
# `install.sh --refresh` (run by `crossctl update`, with CROSS_SHA256 and CROSS_VERSION from version.json) only replaces
# the bundle and re-registers the plugin: no bun install, no join, no rc edits. Its origin is the one pinned in
# ~/.local/share/claude-cross/update.json at install time (R28); CROSS_BASE is ignored there.
# Every download is checked against the release signature (dl/version.json.sig, docs/RELEASING.md) before it is unpacked.
set -euo pipefail

# Everything runs inside main, called on the last line: under `curl | bash` the script arrives on stdin,
# so a partial download never runs, and children get </dev/null so none can swallow the rest of the script.
main() {
BASE="${CROSS_BASE:-https://hub.authcha.cloud}"      # where install.sh and the bundle are served
HUB="${CROSS_HUB_URL:-https://hub.authcha.cloud}"    # hub that enrols this peer
DEST="$HOME/.local/share/claude-cross"
RC_LINE='source ~/.local/share/claude-cross/scripts/claudex.sh'
# The release verifier (plugin/src/release.ts), the release keys and the version of a fresh install: build-dist.sh writes
# them into the installer it serves. --refresh uses the ones of the bundle it is part of instead.
RELEASE_TS="" RELEASE_KEYS="" RELEASE_VERSION=""

say() { printf 'crosstalk: %s\n' "$*"; }
die() { printf 'crosstalk: %s\n' "$*" >&2; exit 1; }

ver() { [ -f "$1/plugin/.claude-plugin/plugin.json" ] || return 0; sed -n 's/.*"version" *: *"\([0-9][0-9.]*\)".*/\1/p' "$1/plugin/.claude-plugin/plugin.json" 2>/dev/null | head -n 1; }
sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }

# R28: updates come only from the origin pinned at install time, never from a project's peer config or the environment.
# https://host[:port] plus optional plain path segments (no dot segments); plain http only for 127.0.0.1/localhost with
# CROSS_DEV=1 (tests). A bare origin serves the bundle under /dl (the hub); one with a path is the download dir itself
# (a GitHub release's latest/download, whose assets are flat). plugin/src/update.ts (pinnedBase, dlBase) does the same.
check_base() {
  if ! [[ "$1/" =~ /\.+/ ]]; then
    [[ "$1" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?(/[A-Za-z0-9._~-]+)*$ ]] && return 0
    [ "${CROSS_DEV:-}" = 1 ] && [[ "$1" =~ ^http://(127\.0\.0\.1|localhost)(:[0-9]+)?(/[A-Za-z0-9._~-]+)*$ ]] && return 0
  fi
  die "refusing update origin '$1': must be https://host[/path]"
}

# `claude plugin …` with a hard limit (CROSS_CLAUDE_TIMEOUT s, default 60), in plain bash because macOS has no timeout(1).
# Polls in the foreground instead of a background watcher, so no sleep or watcher process outlives cl().
cl() {
  claude "$@" </dev/null & local p=$! rc=0 n=$(( ${CROSS_CLAUDE_TIMEOUT:-60} * 10 ))
  while kill -0 "$p" 2>/dev/null; do
    if [ "$n" -le 0 ]; then kill "$p" 2>/dev/null || true; break; fi
    sleep 0.1; n=$((n - 1))
  done
  wait "$p" || rc=$?
  [ "$rc" = 0 ] || printf 'crosstalk: claude plugin %s failed (exit %s)\n' "$*" "$rc" >&2
  return "$rc"
}

# Marketplace refresh + reinstall. Claude Code runs the plugin from a cached copy keyed by version, and `plugin update`
# does not refresh it while the version is unchanged, so this reinstalls to pick up the new code (from the next session
# start). Explicit || return: under `if ! register`, set -e does not apply inside the function.
# Before 0.4.0 the plugin was cross@claude-cross: that plugin and marketplace are removed first (best effort), and the
# token, its env file and project .claude/cross.json stay as they are. A pre-rename bundle (the restore path below) is
# registered under its own old id. Names are matched as whole listing lines: a marketplace's "Source: Folder (...)"
# line shows ~/.local/share/claude-cross. On success the id is recorded in $DEST/.plugin-id (crossctl update reads it).
has() { printf '%s\n' "$1" | grep -E "(^|[[:space:]])$2[[:space:]]*\$" >/dev/null; }
register() {
  local mp=crosstalk id=crosstalk@crosstalk mks pls
  if grep -q '"claude-cross"' "$DEST/.claude-plugin/marketplace.json" 2>/dev/null; then mp=claude-cross id=cross@claude-cross; fi
  mks="$(cl plugin marketplace list 2>/dev/null || true)"
  pls="$(cl plugin list 2>/dev/null || true)"
  # unconditional (a listing can fail), errors ignored and silenced: absent is fine
  if [ "$mp" = crosstalk ]; then
    cl plugin uninstall cross@claude-cross >/dev/null 2>&1 || true
    cl plugin marketplace remove claude-cross >/dev/null 2>&1 || true
  else # restoring a pre-rename bundle after a failed new install: drop what that attempt registered
    cl plugin uninstall crosstalk@crosstalk >/dev/null 2>&1 || true
    cl plugin marketplace remove crosstalk >/dev/null 2>&1 || true
  fi
  if has "$mks" "$mp"; then
    say "marketplace $mp already added; refreshing it"
    cl plugin marketplace update "$mp" || return 1
  else
    cl plugin marketplace add "$DEST" || return 1
  fi
  if has "$pls" "$id"; then
    say "plugin $id already installed; reinstalling it"
    cl plugin uninstall "$id" || return 1
  fi
  cl plugin install "$id" || return 1
  # Both plugins installed would mean two hub connections for one peer. The plugin running as the old id stays inert
  # under the new claudex (channel.ts idMismatch), but without .plugin-id the next crossctl update retries the removal.
  if [ "$mp" = crosstalk ] && has "$(cl plugin list 2>/dev/null || true)" 'cross@claude-cross'; then
    cl plugin uninstall cross@claude-cross >/dev/null 2>&1 || true
    if has "$(cl plugin list 2>/dev/null || true)" 'cross@claude-cross'; then
      printf 'crosstalk: the old plugin cross@claude-cross is still installed; the next update retries (or run: claude plugin uninstall cross@claude-cross)\n' >&2
      return 0
    fi
  fi
  echo "$id" > "$DEST/.plugin-id"
}

# One refresh at a time: mkdir is atomic everywhere. A lock is stale only if its recorded owner is dead, or it is older
# than 20 minutes (above a refresh's worst case). No pid yet (caught between mkdir and the pid write) counts as held.
# Takeover renames the stale lock away first, so of several contenders only one wins; losers skip. Returns 1 if held.
lock() {
  local L="$DEST.lock" pid
  if ! mkdir "$L" 2>/dev/null; then
    if [ -z "$(find "$L" -maxdepth 0 -mmin +20 2>/dev/null)" ]; then
      pid="$(cat "$L/pid" 2>/dev/null || true)"
      if [ -z "$pid" ] || kill -0 "$pid" 2>/dev/null; then return 1; fi
    fi
    mv "$L" "$L.stale.$$" 2>/dev/null || return 1
    rm -rf "$L.stale.$$"
    mkdir "$L" 2>/dev/null || return 1
  fi
  { echo $$ > "$L/pid.$$" && mv "$L/pid.$$" "$L/pid"; } 2>/dev/null || return 1
  [ "$(cat "$L/pid" 2>/dev/null)" = "$$" ] || return 1
  LOCKED=1
  rm -rf "$(dirname "$DEST")"/.claude-cross.?????? # temp dirs of an interrupted refresh
}

# Download, verify, unpack beside $DEST (same filesystem, so the swap is two renames), swap in, register. Any failure
# leaves the previous install in place; if Claude Code refuses the new bundle, the old one is put back and re-registered.
# $DEST/.refresh-pending marks a swapped-in bundle whose registration has not completed; crossctl update retries it.
refresh() {
  mkdir -p "$(dirname "$DEST")"
  LOCKED=0 TMP=""
  trap '[ -z "$TMP" ] || rm -rf "$TMP"; [ "$LOCKED" != 1 ] || [ "$(cat "$DEST.lock/pid" 2>/dev/null)" != "$$" ] || rm -rf "$DEST.lock"' EXIT
  if ! lock; then
    [ "$1" = quiet-skip ] || die "another crosstalk install or update is running; try again shortly"
    say "another update is running; skipping"
    exit 0
  fi
  TMP="$(mktemp -d "$(dirname "$DEST")/.claude-cross.XXXXXX")"
  local dl="$BASE"
  [[ "$BASE" =~ ^https?://[^/]+$ ]] && dl="$BASE/dl"
  say "downloading $dl/claude-cross.tar.gz"
  curl -fsSL --proto-redir =https --connect-timeout 3 --max-time 120 --speed-limit 10240 --speed-time 5 "$dl/claude-cross.tar.gz" -o "$TMP/claude-cross.tar.gz" </dev/null || die "download of $dl/claude-cross.tar.gz failed"
  local want="${CROSS_SHA256:-}"
  if [ -z "$want" ]; then
    curl -fsSL --proto-redir =https --connect-timeout 3 --max-time 30 "$dl/claude-cross.tar.gz.sha256" -o "$TMP/sum" </dev/null || die "download of the checksum failed"
    want="$(cut -d' ' -f1 "$TMP/sum")"
  fi
  [ "$(sha256 "$TMP/claude-cross.tar.gz")" = "$want" ] || die "checksum mismatch for claude-cross.tar.gz; not installing"
  # The release signature, checked against the keys the current install pins; if it pins none (an install from before
  # signed releases, or none at all), the keys of this installer, trusted only as far as the installer itself is. The
  # verifier runs from $TMP, never the project dir (bunfig.toml, .env). Missing, bad or replayed: plugin/src/release.ts.
  local vts vkeys out floor
  if [ -n "$RELEASE_TS" ]; then
    printf '%s\n' "$RELEASE_TS" > "$TMP/release.ts"; printf '%s\n' "$RELEASE_KEYS" > "$TMP/release-keys.json"
    vts="$TMP/release.ts" vkeys="$TMP/release-keys.json"
  elif [ -n "${SELF:-}" ] && [ -f "$SELF/plugin/src/release.ts" ]; then
    vts="$SELF/plugin/src/release.ts" vkeys="$SELF/plugin/release-keys.json"
  else
    die "this installer carries no release verifier (build it with scripts/build-dist.sh); not installing"
  fi
  if grep -q '"id"' "$DEST/plugin/release-keys.json" 2>/dev/null; then vkeys="$DEST/plugin/release-keys.json"; fi
  # rollback floor: the installed version, or for a fresh install the installer's own
  floor="$(ver "$DEST")"; [ -n "$floor" ] || floor="$RELEASE_VERSION"
  curl -fsSL --proto-redir =https --connect-timeout 3 --max-time 30 "$dl/version.json.sig" -o "$TMP/sig" </dev/null 2>/dev/null || rm -f "$TMP/sig"
  local va=(verify --keys "$vkeys" --tarball "$TMP/claude-cross.tar.gz" --sha256 "$want")
  [ ! -f "$TMP/sig" ] || va+=(--sig "$TMP/sig")
  [ -z "$floor" ] || va+=(--installed "$floor")
  [ -z "${CROSS_VERSION:-}" ] || va+=(--version "$CROSS_VERSION")
  [ "${CROSS_ALLOW_DOWNGRADE:-}" != 1 ] || va+=(--allow-downgrade)
  out="$(builtin cd "$TMP" && bun --no-env-file "$vts" "${va[@]}" </dev/null)" || exit 1
  mkdir "$TMP/x"
  tar xzf "$TMP/claude-cross.tar.gz" -C "$TMP/x" || die "cannot unpack claude-cross.tar.gz; not installing"
  [ -f "$TMP/x/plugin/.claude-plugin/plugin.json" ] || die "bundle has no plugin/.claude-plugin/plugin.json; not installing"
  case "$out" in
    "") ;; # no key pinned anywhere: the sha256 alone, as before signed releases
    "signature verified: "*) # the bundle must carry the chain of trust on (pins the key trust goes to, keeps revocations)
      (builtin cd "$TMP" && bun --no-env-file "$vts" check-bundle --keys "$vkeys" --sig "$TMP/sig" --bundle "$TMP/x" </dev/null) || exit 1
      say "$out" ;;
    *) die "unexpected answer from the release verifier; not installing" ;;
  esac
  printf '{"base":"%s"}\n' "$BASE" > "$TMP/x/update.json"
  : > "$TMP/x/.refresh-pending"
  if [ -e "$DEST" ]; then mv "$DEST" "$TMP/old"; fi
  mv "$TMP/x" "$DEST" || { [ ! -e "$TMP/old" ] || mv "$TMP/old" "$DEST"; die "cannot move the new bundle into $DEST"; }
  # local/ (local mode's hub database) moves along at once: $TMP is deleted on exit, and it must never go with it.
  if [ -d "$TMP/old/local" ] && ! mv "$TMP/old/local" "$DEST/local"; then
    rm -rf "$DEST"; mv "$TMP/old" "$DEST"; die "cannot carry $DEST/local into the new bundle; previous version kept"
  fi
  say "unpacked to $DEST"
  if ! register; then
    if [ -e "$TMP/old" ]; then
      { [ ! -d "$DEST/local" ] || mv "$DEST/local" "$TMP/old/local"; } && rm -rf "$DEST" && mv "$TMP/old" "$DEST" \
        || die "Claude Code did not accept the new plugin, and the previous files could not be put back"
      register >/dev/null 2>&1 || die "Claude Code did not accept the new plugin, nor the previous version's files (put back); run: crossctl update"
      die "Claude Code did not accept the new plugin; previous version restored"
    fi
    die "Claude Code did not accept the plugin"
  fi
  rm -f "$DEST/.refresh-pending"
}

if [ "${1:-}" = --refresh ]; then
  command -v claude >/dev/null 2>&1 || die "'claude' (Claude Code) is not on PATH"
  command -v curl >/dev/null 2>&1 || die "'curl' is required"
  command -v bun >/dev/null 2>&1 || die "'bun' is required"
  SELF="$(builtin cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." >/dev/null && pwd)" # the bundle this script is part of
  BASE="$(sed -n 's/.*"base" *: *"\([^"]*\)".*/\1/p' "$DEST/update.json" 2>/dev/null || true)"
  [ -n "$BASE" ] || die "no update origin in $DEST/update.json; re-run the installer"
  check_base "$BASE"
  refresh quiet-skip
  return
fi
# --hosted [peer]: a new hosted hub through the control plane's GitHub device flow (hosted_signin below). Inert, with no
# side effect at all, unless CROSS_HOSTED=1.
HOSTED=0
if [ "${1:-}" = --hosted ]; then
  [ "${CROSS_HOSTED:-}" = 1 ] || { printf 'crosstalk: hosted hubs are not available yet\n' >&2; exit 2; }
  shift; HOSTED=1
  CONTROL="${CROSS_CONTROL:-https://app.crosstalk.frontier-labs.in}"
  [[ "$CONTROL" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?$ ]] || { [ "${CROSS_DEV:-}" = 1 ] && [[ "$CONTROL" =~ ^http://(127\.0\.0\.1|localhost)(:[0-9]+)?$ ]]; } \
    || die "refusing control plane '$CONTROL': must be https://host[:port]"
fi
check_base "$BASE"

# Friendly output for the one-line install (--refresh above stays as it was): colours and a spinner only when stdout
# is a terminal and NO_COLOR is unset; plain "crosstalk: ..." lines otherwise (logs, pipes, tests).
FANCY=0 B="" G="" R="" D="" Z=""
if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
  FANCY=1 B=$'\e[1m' G=$'\e[32m' R=$'\e[31m' D=$'\e[2m' Z=$'\e[0m'
  say() { printf '  %s%s%s\n' "$D" "$*" "$Z"; }
  die() { printf '%s\xe2\x9c\x97 %s%s\n' "$R" "$*" "$Z" >&2; exit 1; }
fi
N=0
step() { N=$((N + 1)); if [ "$FANCY" = 1 ]; then printf '%s[%d/4] %s%s\n' "$B" "$N" "$1" "$Z"; else say "[$N/4] $1"; fi; }
ok() { if [ "$FANCY" = 1 ]; then printf '  %s\xe2\x9c\x93%s %s\n' "$G" "$Z" "$1"; else say "$1"; fi; }
# Runs "$@" behind a spinner on a terminal, its output kept in a log that is shown only if it fails; elsewhere it just
# runs "$@". The subshell gets its own EXIT trap (refresh's lock cleanup), so ours is never replaced.
# A bundle whose crossctl predates CROSS_JOIN_CODE (0.4.x, a mixed deploy) needs the code as an argument as well.
code_arg() { grep -q CROSS_JOIN_CODE "$DEST/plugin/bin/crossctl.ts" 2>/dev/null || printf '%s' "$CODE"; }
spin() {
  local msg="$1"; shift
  if [ "$FANCY" != 1 ]; then "$@"; return; fi
  local log p i=0 rc=0 f=(⠋ ⠙ ⠹ ⠸ ⠼ ⠴ ⠦ ⠧ ⠇ ⠏)
  log="$(mktemp)"
  ( "$@" ) >"$log" 2>&1 </dev/null & p=$!
  # A background job ignores Ctrl-C in a script, so pass it on: stop the step instead of leaving it running.
  # The step's own children (curl, claude, bun) may still finish; waiting lets refresh's EXIT trap release its lock.
  trap 'kill "$p" 2>/dev/null; wait "$p" 2>/dev/null; printf "\n"; rm -f "$log"; exit 130' INT
  while kill -0 "$p" 2>/dev/null; do printf '\r  %s %s' "${f[i++ % 10]}" "$msg"; sleep 0.1; done
  trap - INT
  wait "$p" || rc=$?
  if [ "$rc" = 0 ]; then printf '\r  %s\xe2\x9c\x93%s %s\n' "$G" "$Z" "$msg"; grep 'signature verified: ' "$log" || true
  else printf '\r  %s\xe2\x9c\x97%s %s\n' "$R" "$Z" "$msg"; sed 's/^/    /' "$log" >&2; fi
  rm -f "$log"
  return "$rc"
}

USAGE="usage: curl -fsSL $BASE/install.sh | bash -s -- <invite-code> <machine-name>   (get the line from your hub: /invite in its Telegram bot, or crossctl-admin invite <name>)
       curl -fsSL $BASE/install.sh | CROSS_JOIN_CODE=<invite-code> bash -s -- <machine-name>   (the same, with the code off the command line)
       curl -fsSL $BASE/install.sh | bash   (no code: local mode, sessions on this machine only)"
NAME_OK='^[a-z0-9][a-z0-9._@-]{0,62}$'
# The code may come in CROSS_JOIN_CODE instead of the first argument, which keeps it off this script's own command line.
if [ "$HOSTED" = 1 ]; then
  [ $# -le 1 ] || die "$USAGE"
  CODE="" PEER="${1:-}" LOCAL=0 # the code comes from the control plane
elif [ -n "${CROSS_JOIN_CODE:-}" ]; then
  [ $# -le 1 ] || die "$USAGE"
  CODE="$CROSS_JOIN_CODE" PEER="${1:-}" LOCAL=0
else
  [ $# -le 2 ] || die "$USAGE"
  CODE="${1:-}" PEER="${2:-}" LOCAL=0
fi
unset CROSS_JOIN_CODE # passed to crossctl join explicitly, never inherited by anything else
if [ "$HOSTED" = 0 ] && [ -z "$CODE" ]; then
  LOCAL=1 # no invite code: local mode (crossctl local), a hub on 127.0.0.1 for this machine's sessions
elif [ -z "$PEER" ]; then
  # Under curl | bash stdin is the script itself: ask on the terminal, and only if there is one.
  { : </dev/tty; } 2>/dev/null || die "$USAGE"
  while :; do
    read -rp "Name for this machine (e.g. laptop, api-server): " PEER </dev/tty || die "$USAGE"
    [[ "$PEER" =~ $NAME_OK ]] && break
    printf "invalid name '%s': use lowercase letters, digits, . _ @ - (no spaces)\n" "$PEER" >&2
  done
fi
[ "$LOCAL" = 1 ] || [[ "$PEER" =~ $NAME_OK ]] || die "invalid peer name '$PEER' (lowercase letters, digits, . _ @ -)"
# A build with no default hub (the public page): an invite code only makes sense for the hub that issued it.
[ "$LOCAL" = 1 ] || [ "$HOSTED" = 1 ] || [ -n "$HUB" ] || die "no hub to join: run the installer your hub serves (https://<your-hub>/install.sh), or set CROSS_HUB_URL=https://<your-hub> before this command"
# The control plane hands out one invite for a new hub's first machine: never spend it on a name already joined here.
[ "$HOSTED" = 0 ] || [ ! -f "$HOME/.claude/channels/cross/$PEER.env" ] \
  || die "already joined as $PEER on this machine (~/.claude/channels/cross/$PEER.env); a new hosted hub needs a new machine name"

step "Checking requirements"
command -v claude >/dev/null 2>&1 || die "'claude' (Claude Code) is not on PATH; install it first: https://docs.claude.com/en/docs/claude-code"
command -v curl >/dev/null 2>&1 || die "'curl' is required; install it with your package manager and re-run"
ok "Claude Code and curl found"

BUN_INSTALL_URL="${CROSS_BUN_INSTALL_URL:-https://bun.sh/install}"
if ! command -v bun >/dev/null 2>&1; then
  say "bun not found: installing it with the official script (curl -fsSL $BUN_INSTALL_URL | bash)"
  # The inner bash reads its script from the pipe; only curl gets </dev/null.
  spin "Installing bun" bash -c 'curl -fsSL --proto-redir =https "$1" </dev/null | bash' _ "$BUN_INSTALL_URL"
  export PATH="${BUN_INSTALL:-$HOME/.bun}/bin:$PATH" # for the rest of this run
  command -v bun >/dev/null 2>&1 || die "bun install failed; install it from https://bun.sh and re-run this line"
  say "installed bun $(bun --version) (open a new shell, or add ~/.bun/bin to PATH, to use it later)"
fi

step "Installing the crosstalk plugin"
spin "Downloading, verifying and registering with Claude Code" refresh install

# --hosted: the device flow (POST /api/device/start, then /api/device/poll until done, refused or expired, at most 15
# minutes). Answers are checked by bun (never eval), in an empty directory with no env file; the handle and the invite
# code go to curl on stdin and are never printed. Sets HUB and CODE for the join below.
HOSTED_JS='
const dev = process.env.CROSS_DEV === "1", SEG = "(/(?!\\.+(?:/|$))[A-Za-z0-9._~-]+)*";
const bad = () => { console.error("crosstalk: unexpected answer from the control plane"); process.exit(1); };
const out = (...a) => { console.log(a.join("\n")); process.exit(0); };
const str = (v, re) => typeof v === "string" && re.test(v);
const int = (v, lo, hi, d) => (Number.isInteger(v) ? Math.min(hi, Math.max(lo, v)) : d);
let j; try { j = JSON.parse(await Bun.stdin.text()); } catch { bad(); }
if (!j || typeof j !== "object") bad();
if (process.env.MODE === "start") {
  if (!str(j.handle, /^[A-Za-z0-9_-]{16,256}$/) || !str(j.user_code, /^[A-Z0-9-]{4,16}$/)) bad();
  // the control plane relays the GitHub device flow: any other address would be a phishing page, never shown
  if (j.verification_uri !== "https://github.com/login/device") { console.error("crosstalk: unexpected sign-in address from the control plane; not continuing"); process.exit(1); }
  out(j.handle, j.user_code, j.verification_uri, int(j.interval, 1, 60, 5), int(j.expires_in, 1, 900, 900));
}
const hub = str(j.hub, new RegExp(`^https://[A-Za-z0-9.-]+${SEG}$`)) || (dev && str(j.hub, new RegExp(`^http://(127\\.0\\.0\\.1|localhost)(:[0-9]+)?${SEG}$`)));
if (j.status === "pending") out("pending", int(j.interval, 1, 60, 5), j.confirm_url ? "confirm" : "-");
if (j.status === "done") { if (!hub || !str(j.code, /^[A-Za-z0-9_-]{6,64}$/)) bad(); out("done", j.hub, j.code); }
if (j.status === "refused") out("refused", str(j.reason, /^[a-z_]{1,40}$/) ? j.reason : "unknown");
if (j.status === "expired") out("expired");
bad();
'
# device <start|poll> <json body>: POST it and print the checked answer. No redirects, no Origin, no cookies, no ~/.curlrc
# (-q), https only (plain http only for the CROSS_DEV loopback control plane accepted above). Returns 1 for an answer
# that does not check out; 3 for a failed request worth retrying (network, 429, 5xx) and 4 for a permanent one (other
# 4xx), printing a one-line reason instead of an answer.
device() {
  local jd out code rc=0 proto="=https"
  case "$CONTROL" in http://*) proto="=http" ;; esac
  out="$(printf '%s' "$2" | curl -q -s --proto "$proto" --connect-timeout 5 --max-time 30 -X POST -H 'Content-Type: application/json' \
    --data-binary @- -w '\n%{http_code}' "$CONTROL/api/device/$1")" || { printf 'network error, curl exit %s' "$?"; return 3; }
  code="${out##*$'\n'}" out="${out%$'\n'*}"
  case "$code" in
    2[0-9][0-9]) ;;
    429|5[0-9][0-9]) printf 'HTTP %s' "$code"; return 3 ;;
    *) printf 'HTTP %s' "$code"; return 4 ;;
  esac
  # bun runs only in a fresh empty directory: never in the project's (bunfig.toml preloads), even if mktemp fails
  jd="$(mktemp -d)" || return 1
  [ -n "$jd" ] && [ -d "$jd" ] || return 1
  printf '%s' "$out" | (cd "$jd" || exit 1; MODE="$1" bun --no-env-file -e "$HOSTED_JS") || rc=$?
  rm -rf "$jd"
  return "$rc"
}
hosted_signin() {
  local a rc
  rc=0; a="$(device start "{\"peer\":\"$PEER\"}")" || rc=$?
  [ "$rc" = 0 ] || die "could not start the sign-in with $CONTROL${a:+ ($a)}"
  set -f; set -- $a; set +f # five checked values, none with spaces or wildcards
  local handle="$1" interval="$4" deadline=$(( $(date +%s) + $5 ))
  local mins=$(( ($5 + 59) / 60 )) unit=minutes last="" asked=""
  [ "$mins" != 1 ] || unit=minute
  say "To create your hub, open $3 and enter the code $2 (sign in with GitHub; waiting up to $mins $unit)"
  while :; do
    sleep "$interval"
    [ "$(date +%s)" -lt "$deadline" ] || die "the sign-in expired; run this line again"
    # A failed request is retried until the deadline: the answer that carries the new hub's only invite may be next.
    rc=0; a="$(device poll "{\"handle\":\"$handle\"}")" || rc=$?
    if [ "$rc" = 3 ]; then # one line per distinct failure, then quiet retries until the deadline
      [ "$a" = "$last" ] || say "the control plane did not answer ($a); still trying"
      last="$a"; continue
    fi
    [ "$rc" != 4 ] || die "the control plane refused the sign-in ($a); run this line again"
    [ "$rc" = 0 ] || die "the sign-in failed (see above); run this line again"
    set -f; set -- $a; set +f
    case "$1" in
      pending) interval="$2"
        # approved on GitHub: the owner must now press Add on the dashboard (our own CROSS_CONTROL, never a URL from the answer)
        [ "$3" != confirm ] || [ -n "$asked" ] || { say "Approved on GitHub. Now confirm the machine '$PEER': sign in at $CONTROL and press Add on your dashboard"; asked=1; } ;;
      done) HUB="$2" CODE="$3"; ok "signed in; your hub is ready"; return 0 ;;
      refused) [ "$2" = use_dashboard ] && die "this GitHub account already has a hub: add this machine from the dashboard at $CONTROL"
        die "the control plane refused: $2" ;;
      *) die "the sign-in expired; run this line again" ;;
    esac
  done
}
[ "$HOSTED" = 0 ] || hosted_signin

if [ "$LOCAL" = 1 ]; then
  step "Starting local mode (a hub on 127.0.0.1, no server needed)"
  # From the install dir (never the project's bunfig.toml/.env); CROSS_LOCAL_PORT overrides the default port 47801.
  P="$PWD"
  (cd "$DEST" && CROSS_PROJECT_DIR="$P" bun --no-env-file plugin/bin/crossctl.ts local ${CROSS_LOCAL_PORT:+--port "$CROSS_LOCAL_PORT"} </dev/null) \
    || die "local mode did not start (see the line above)"
elif [ -f "$HOME/.claude/channels/cross/$PEER.env" ]; then
  step "Joining the hub as $PEER"
  # Already joined: the code still gets one try with --force. The hub hands out a token for a name that already exists
  # only for a rotation code (/rotate <peer>), which has already invalidated the old token, so replacing it is right.
  # Anything else (the used code of a plain re-run, an invite for a taken name) is refused without writing anything
  # and without burning the code, and the existing credentials stay. Assumes the token file is for this hub (one hub).
  # Run from an empty directory: join writes .claude/cross.json in its cwd, and the project's (with its tags) must stay.
  # crossctl's messages never contain the token.
  JD="$(mktemp -d)"
  if why="$(cd "$JD" && CROSS_JOIN_CODE="$CODE" bun "$DEST/plugin/bin/crossctl.ts" join $(code_arg) --name "$PEER" --hub "$HUB" --force </dev/null 2>&1 >/dev/null)"; then
    ok "already joined as $PEER; the code was a rotation code: new token saved to ~/.claude/channels/cross/$PEER.env"
  else
    say "already joined as $PEER (credentials in ~/.claude/channels/cross/$PEER.env); code not accepted (${why#crossctl: }), keeping the existing credentials"
  fi
  rm -rf "$JD"
  mkdir -p .claude
  [ -f .claude/cross.json ] || printf '{"peer":"%s"}\n' "$PEER" > .claude/cross.json
else
  step "Joining the hub as $PEER"
  HINT="could not join (see the line above); if the code was refused or expired, get a fresh line with /invite in the hub's Telegram bot (codes are single use, 10 minutes)"
  if [ "$FANCY" = 1 ]; then
    CROSS_JOIN_CODE="$CODE" spin "Exchanging the invite code for a token" bun "$DEST/plugin/bin/crossctl.ts" join $(code_arg) --name "$PEER" --hub "$HUB" || die "$HINT"
  else
    CROSS_JOIN_CODE="$CODE" bun "$DEST/plugin/bin/crossctl.ts" join $(code_arg) --name "$PEER" --hub "$HUB" </dev/null || die "$HINT"
  fi
fi

step "Setting up the claudex command"
for rc in "$HOME/.bashrc" "$HOME/.zshrc"; do
  if [ -f "$rc" ] && ! grep -qF "$RC_LINE" "$rc"; then
    printf '\n%s\n' "$RC_LINE" >> "$rc"
    ok "added claudex to $rc"
  fi
done

VER="$(sed -n 's/.*"version" *: *"\([^"]*\)".*/\1/p' "$DEST/plugin/.claude-plugin/plugin.json" 2>/dev/null || true)"
if [ "$FANCY" = 1 ]; then LINE="${D}$(printf '%.0s\xe2\x94\x80' {1..60})${Z}"; else LINE="$(printf '%.0s-' {1..60})"; fi
printf '\n%s\n %s\xe2\x9c\x93 crosstalk is ready%s\n' "$LINE" "$G$B" "$Z"
if [ "$LOCAL" = 1 ]; then
  printf '   %-9s %s\n' mode "local (hub on 127.0.0.1, this machine only)" plugin "crosstalk@crosstalk ${VER:-?}"
  printf '   %-9s %s\n' next "open a new shell (or run: $RC_LINE)" "" "then run ${B}claudex${Z} in two projects: each joins the local hub, and they can message each other"
  printf '   %-9s %s\n' later "crossctl connect <hub-url> <code> moves a project to your own hub"
else
  printf '   %-9s %s\n' machine "$PEER" plugin "crosstalk@crosstalk ${VER:-?}" project "$PWD"
  printf '   %-9s %s\n' next "open a new shell (or run: $RC_LINE)" "" "then run ${B}claudex${Z} in $PWD"
fi
printf '%s\n' "$LINE"
}

main "$@"
