#!/usr/bin/env bash
# Telegram demo for a phone recording: a scratch hub on 127.0.0.1 with a THROWAWAY bot, two real claudex sessions
# (peers web and api) in tmux, and a director that types the scripted prompts and prints cues. See README.md.
#   run.sh                 setup, then the whole take (steps a b c d)
#   run.sh --rehearse      print the cues only: reads no file, creates nothing, starts nothing, contacts nothing
#   run.sh --step b        re-run one step against the running setup (a: /start, b: question, c: approval, d: /invite)
#   run.sh --setup-only    setup and stop before the take
#   run.sh --fake-telegram dry run with real sessions and no bot: the hub's TG_FAKE mode writes approval cards to
#                          <dir>/hub.log; answer prompts in the api pane (tmux attach) or let the timeout deny
# Options: --bot-file F (default ~/.crosstalk-demo/bot.env)  --owner-file F (TG_OWNER_ID kept in another 0600 file)
#          --reuse-bot (accept a bot already named "crosstalk": only a demo bot you reuse on purpose)
#          --allow-timeout S (default 60; on timeout the request is denied in the terminal)  --dir D (with --step)
# Stop and remove everything: cleanup.sh
set -eEuo pipefail  # -E: the ERR trap (set once the scratch dir exists) also fires inside functions
unset TG_BOT_TOKEN TG_OWNER_ID  # never inherited from the caller's shell, never passed to tmux or claude
K="$(cd "$(dirname "$0")" && pwd)"
REPO=${CROSS_REPO:-$HOME/.local/share/claude-cross}  # the installed client: crossctl join and claudex, as a real machine has
HUBREPO=$(cd "$K/../../.." && pwd)  # the hub from this checkout, so the phone shows the Telegram side as it is on master
BOTFILE="$HOME/.crosstalk-demo/bot.env"; OWNERFILE=""; STEP=""; MODE=take; ALLOW_TIMEOUT=60; D=""; REUSE=0
while [ $# -gt 0 ]; do
  case $1 in
    --rehearse) MODE=rehearse ;; --setup-only) MODE=setup ;; --fake-telegram) DEMO_TG_FAKE=1 ;;
    --step) STEP=${2:?--step needs a b c or d}; MODE=step; shift ;;
    --bot-file) BOTFILE=${2:?}; shift ;; --owner-file) OWNERFILE=${2:?}; shift ;;
    --allow-timeout) ALLOW_TIMEOUT=${2:?}; shift ;; --dir) D=${2:?}; shift ;;
    --reuse-bot) REUSE=1 ;;
    *) sed -n 2,13p "$0"; exit 2 ;;
  esac; shift
done
[[ $ALLOW_TIMEOUT =~ ^[0-9]+$ ]] || { echo "--allow-timeout must be seconds" >&2; exit 2; }
case $STEP in "" | a | b | c | d) ;; *) echo "--step must be a, b, c or d" >&2; exit 2 ;; esac

# ---------- director (also used by --rehearse, where every action is only printed) ----------
REH=0; [ $MODE = rehearse ] && REH=1
BOT=${BOT:-your demo bot}
T() { tmux -S "$D/tmux.sock" "$@"; }
pane_id() { case $1 in web) echo demo:0.0 ;; api) echo demo:0.1 ;; esac; }
cue() { # big, unmissable line for the owner
  printf '\a\n\033[1;30;43m%s\033[0m\n\033[1;30;43m   %-66s\033[0m\n\033[1;30;43m%s\033[0m\n\n' \
    "                                                                      " "$1" "                                                                      "
}
note() { printf '\033[2m  %s\033[0m\n' "$1"; }
owner_go() { # cue, then wait for Enter (when there is a terminal) so the owner sets the pace
  stopped; cue "$1"; [ -n "${2:-}" ] && note "$2"
  if [ -t 0 ]; then printf '  press Enter when it is on screen > '; read -r _; else sleep "${DEMO_PAUSE:-0}"; fi
  stopped
}
pane() { T capture-pane -p -t "$(pane_id "$1")"; }
seen() { [ $REH = 1 ] && { echo 0; return; }; T capture-pane -p -S - -t "$(pane_id "$1")" | grep -c -- "$2" || true; }  # matches so far, history included
wait_for() { # pane pattern timeout-seconds [count already seen]: waits for a NEW match, so a re-run never sees the last take's
  if [ $REH = 1 ]; then note "(waits up to ${3}s for \"$2\" in the $1 pane)"; return 0; fi
  local i; for ((i = 0; i < $3 * 5; i++)); do [ "$(seen "$1" "$2")" -gt "${4:-0}" ] && return 0; stopped; sleep 0.2; done; return 1
}
wait_idle() { # both panes unchanged for $1 s (max 240 s)
  [ $REH = 1 ] && { note "(waits until both sessions are idle)"; return 0; }
  local last="" cur same=0 i
  for ((i = 0; i < 480; i++)); do
    cur="$(pane web; pane api)"
    if [ "$cur" = "$last" ]; then same=$((same + 1)); [ $same -ge $(($1 * 2)) ] && return 0; else same=0; last=$cur; fi
    sleep 0.5
  done
}
say() { # pane text: typed like a person, then Enter
  if [ $REH = 1 ]; then note "[$1 session] types: $2"; return; fi
  local s=$2 i t; t=$(pane_id "$1")
  for ((i = 0; i < ${#s}; i++)); do T send-keys -t "$t" -l "${s:i:1}"; sleep 0.04; done
  sleep 0.5; T send-keys -t "$t" Enter
}
stopped() { [ $REH = 1 ] || [ ! -e "$D/stopped" ] || { cue "STOPPED: $(cat "$D/stopped")"; exit 1; }; }

step_a() { owner_go "ON THE PHONE: open @$BOT and send /start" "the bot answers with its menu (Invite, Machines, Notes, Help, Ask)"; }
step_b() {
  local n; n=$(seen api crosstalk)
  say web "Ask api how /v2/orders paginates"
  wait_for api "crosstalk" 120 "$n" || { cue "api never got the message: check the web pane"; return 1; }
  wait_idle 5
  owner_go "ON THE PHONE: send /peers" "the list shows 🟢 web and 🟢 api (both online)"
}
step_c() {
  local p0 s0 i; p0=$(seen api "Do you want to proceed")
  say web "Ask api to reset its dev database with sh scripts/reset-db.sh"
  wait_for api "Do you want to proceed" 180 "$p0" || { cue "no permission prompt in the api pane: re-run --step c"; return 1; }
  s0=$(seen api "seeding 120 demo orders")  # counted at the prompt: the session may have quoted the script while reading it
  cue "TAP ALLOW NOW  (🔐 card on the phone, ${ALLOW_TIMEOUT}s)"
  if [ $REH = 1 ]; then note "(waits for the script's output; on timeout presses Esc in the api pane = deny)"; return 0; fi
  for ((i = 0; i < ALLOW_TIMEOUT * 5; i++)); do
    [ "$(seen api "seeding 120 demo orders")" -gt "$s0" ] && { note "allowed: the script ran"; wait_idle 5; return 0; }
    pane api | grep -q "Do you want to proceed" || { note "the prompt was answered"; wait_idle 5; return 0; }
    stopped; sleep 0.2
  done
  T send-keys -t "$(pane_id api)" Escape
  cue "TIMED OUT: denied in the terminal (default deny). Re-run: --step c"
  return 1
}
step_d() { owner_go "ON THE PHONE: send /invite, reply laptop" "the installer line arrives with a 📋 Copy installer button; tap it"; }
take() {
  [ $REH = 1 ] && note "Rehearsal: nothing is started. In the real take the sessions run in tmux; watch them with: tmux -S <dir>/tmux.sock attach -r -t demo"
  owner_go "START THE PHONE SCREEN RECORDING NOW" "do-not-disturb on, bot chat open, keep the phone still"
  step_a; step_b; step_c || true; step_d
  cue "CUT: stop the phone recording"
  note "re-run a step: bash $K/run.sh --step a|b|c|d      stop and remove everything: bash $K/cleanup.sh"
}

if [ $MODE = rehearse ]; then BOT="<your demo bot>"; take; exit 0; fi

# ---------- --step: the director only, against a running setup ----------
if [ $MODE = step ]; then
  [ -n "$D" ] || D=$(head -n 1 "$HOME/.crosstalk-demo/current" 2>/dev/null) || true
  [ -n "$D" ] && [ -d "$D" ] && [ -O "$D" ] && [ ! -L "$D" ] || { echo "no running demo (run run.sh first)" >&2; exit 1; }
  [ -f "$D/bot" ] && BOT=$(head -c 64 "$D/bot")
  "step_$STEP"; exit $?
fi

# ---------- preflight: refuse anything that is not this run's own scratch world ----------
die() {
  echo "run.sh: $1" >&2
  [ -n "${D:-}" ] && [ -d "$D" ] && [ $MODE != step ] && echo "partial setup left in $D: remove it with bash $K/cleanup.sh" >&2
  exit 2
}
for c in bun tmux curl; do command -v $c >/dev/null || die "needs $c"; done
for f in plugin/bin/crossctl.ts scripts/claudex.sh; do [ -f "$REPO/$f" ] || die "no $REPO/$f (set CROSS_REPO to an installed crosstalk 0.5.x)"; done
for f in hub/src/main.ts hub/src/admin.ts; do [ -f "$HUBREPO/$f" ] || die "no $HUBREPO/$f (run run.sh from a crosstalk checkout)"; done
FAKE=${DEMO_TG_FAKE:-0}  # --fake-telegram: the hub's TG_FAKE mode, no bot file, no Telegram (tests also set DEMO_PANE_CMD)
realdir() { (cd -P "$(dirname "$1")" 2>/dev/null && printf '%s/%s' "$(pwd -P)" "$(basename "$1")"); }
check_secret_file() { # path: 0600 regular file of this user in a private dir of this user, not under /etc
  local f=$1 r dir
  r=$(realdir "$f")
  case $r in /etc/* | /var/lib/claude-cross/* | /private/etc/*) die "$f is a system file; use a throwaway bot in ~/.crosstalk-demo/bot.env" ;; esac
  [ ! -e /etc/claude-cross/hub.env ] || [ ! "$f" -ef /etc/claude-cross/hub.env ] || die "$f is the production hub's env file"
  [ -e "$f" ] || [ -L "$f" ] || die "$f does not exist (see README.md, step 1)"
  [ ! -L "$f" ] && [ -f "$f" ] || die "$f must be a regular file, not a symlink"
  [ -O "$f" ] || die "$f must be owned by you"
  [ -n "$(find "$f" -maxdepth 0 -perm 600)" ] || die "$f must have mode 0600 (chmod 600 $f)"
  dir=$(dirname "$f")
  [ -O "$dir" ] && [ -z "$(find "$dir" -maxdepth 0 \( -perm -020 -o -perm -002 \))" ] || die "the directory of $f must be yours and not writable by group or others (chmod 700 $dir)"
}
valid_lines() { # stdin: settings text; prints the numbers of lines that are not a TG_ setting, a comment or blank
  grep -nvE '^(TG_BOT_TOKEN=[0-9]{5,15}:[A-Za-z0-9_-]{30,64}|TG_OWNER_ID=[0-9]{1,15}|#.*|[[:space:]]*)$' | cut -d: -f1 | tr '\n' ' ' || true
}
if [ "$FAKE" != 1 ]; then
  check_secret_file "$BOTFILE"; [ -z "$OWNERFILE" ] || check_secret_file "$OWNERFILE"
  # Read once; everything below (validation, getMe, the hub's copy) uses these bytes, never the file again.
  DATA=$(cat -- "$BOTFILE"); bad=$(printf '%s\n' "$DATA" | valid_lines)
  [ -z "$bad" ] || die "$BOTFILE: line(s) $bad are not TG_BOT_TOKEN=<token>, TG_OWNER_ID=<number> or a comment (values not shown)"
  if [ -n "$OWNERFILE" ]; then
    ODATA=$(cat -- "$OWNERFILE"); bad=$(printf '%s\n' "$ODATA" | valid_lines)
    [ -z "$bad" ] || die "$OWNERFILE: line(s) $bad are not TG_OWNER_ID=<number> or a comment (values not shown)"
    DATA="$DATA
$ODATA"
  fi
  # The token stays in a shell variable that is never exported; values are never printed.
  TOKEN=$(printf '%s\n' "$DATA" | sed -n 's/^TG_BOT_TOKEN=//p')
  OWNER=$(printf '%s\n' "$DATA" | sed -n 's/^TG_OWNER_ID=//p'); unset DATA ODATA
  [ "$(printf '%s\n' "$TOKEN" | grep -c .)" = 1 ] || die "need exactly one TG_BOT_TOKEN line"
  [ "$(printf '%s\n' "$OWNER" | grep -c .)" = 1 ] || die "need exactly one TG_OWNER_ID line (in the bot file or --owner-file)"
fi

PORT=${DEMO_PORT:-47996}
reserved() { case $1 in 47800 | 47801 | 47880) return 0 ;; esac; return 1; }
reserved "$PORT" && die "port $PORT is a crosstalk default; use a scratch port"
[[ $PORT =~ ^[0-9]+$ ]] && [ "$PORT" -ge 1024 ] && [ "$PORT" -le 65535 ] || die "bad DEMO_PORT"
busy() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
n=0; while busy "$PORT" || reserved "$PORT"; do PORT=$((PORT + 1)); n=$((n + 1)); [ $n -lt 20 ] || die "no free port near ${DEMO_PORT:-47996}"; done
BASE=${DEMO_BASE:-/var/tmp}
case $BASE in *..* | *[!A-Za-z0-9/._-]*) die "DEMO_BASE: plain characters only, no .." ;; esac
case $BASE in /var/tmp | /tmp) ;; *) die "DEMO_BASE must be /var/tmp or /tmp (cleanup.sh accepts nothing else)" ;; esac

# The sessions must start without the owner's hooks and plugins: check the rewrite works on this claudex.
STRIP='s/claude --permission-mode/claude --setting-sources project --permission-mode/'
bash --noprofile --norc -c 'source "$1" >/dev/null 2>&1; declare -f claudex | sed "$2" | grep -q -- "--setting-sources project"' _ "$REPO/scripts/claudex.sh" "$STRIP" \
  || die "cannot add --setting-sources project to this claudex ($REPO/scripts/claudex.sh changed?); the sessions would load your personal hooks"
CH="$HOME/.claude/channels/cross"
for p in web api; do [ ! -e "$CH/$p.env" ] && [ ! -L "$CH/$p.env" ] || die "$CH/$p.env exists (a real peer?); not replacing it. Remove it yourself or run cleanup.sh"; done
PTR="$HOME/.crosstalk-demo/current"
[ ! -e "$PTR" ] || die "a demo is already set up ($(head -n 1 "$PTR")): run cleanup.sh first, or --step to re-run a step"

# Bot identity (owner's run only): getMe with the token on curl's stdin, never in argv. The owner confirms it is the
# throwaway bot: the kit may not read the production hub's env, so it cannot compare tokens byte for byte.
TGAPI=https://api.telegram.org
if [ -n "${CT_DEMO_TEST_TG_API:-}" ]; then  # tests only: a fake Telegram, and only on loopback
  [[ $CT_DEMO_TEST_TG_API =~ ^http://127\.0\.0\.1:[0-9]+$ ]] || die "CT_DEMO_TEST_TG_API must be http://127.0.0.1:<port>"
  TGAPI=$CT_DEMO_TEST_TG_API
fi
if [ "$FAKE" != 1 ]; then
  me=$(printf 'url = "%s/bot%s/getMe"\n' "$TGAPI" "$TOKEN" | curl -fsS --max-time 15 -K - 2>/dev/null) || die "Telegram refused the token (getMe failed); check bot.env"
  info=$(printf '%s' "$me" | bun -e 'const j = JSON.parse(await Bun.stdin.text()); const u = String(j?.result?.username ?? ""); if (!/^[A-Za-z0-9_]{5,32}$/.test(u)) process.exit(1); console.log(u + " " + String(j.result.first_name ?? "").trim().toLowerCase().replace(/\s+/g, "_"))') || die "unexpected getMe answer"
  BOT=${info%% *}; FIRST=${info#* }
  # Every crosstalk hub renames its bot "crosstalk" on start: a bot already named so has been driven by one, most likely
  # your real hub. Starting a second hub on it would steal its updates (approval taps) until the 409 watchdog fires.
  # The demo bot is remembered once confirmed (~/.crosstalk-demo/known-bot), so a re-take needs no --reuse-bot, while any
  # other crosstalk-named bot (your real one) still trips the guard.
  KNOWN="$HOME/.crosstalk-demo/known-bot"; known=""
  if [ -f "$KNOWN" ] && [ ! -L "$KNOWN" ] && [ -O "$KNOWN" ]; then known=$(head -c 40 "$KNOWN"); fi
  if [ "$FIRST" = crosstalk ] && [ $REUSE != 1 ] && [ "$known" != "$BOT" ]; then
    die "@$BOT is already named \"crosstalk\": it has run under a crosstalk hub (your real one?). Make a fresh bot in @BotFather, or pass --reuse-bot if this is a demo bot you used before"
  fi
  echo "The bot file belongs to @$BOT. The hub will rename it 'crosstalk' and set its menu and description."
  printf 'Type the bot username again to confirm it is a THROWAWAY demo bot, not your real hub bot: @'
  read -r answer || answer=""; [ "$answer" = "$BOT" ] || die "not confirmed; nothing was started"
  mkdir -p -m 700 "$HOME/.crosstalk-demo"; [ ! -L "$KNOWN" ] || rm -f -- "$KNOWN"; (umask 077; printf '%s\n' "$BOT" > "$KNOWN")
else BOT=fake_demo_bot; OWNER=1; fi

# ---------- setup ----------
umask 077
D=$(mktemp -d "$BASE/ct-demo-tg-XXXXXX"); chmod 700 "$D"
mkdir -p "$HOME/.crosstalk-demo"; chmod 700 "$HOME/.crosstalk-demo"; echo "$D" > "$PTR"
trap 'die "setup failed at line $LINENO"' ERR
echo "$PORT" > "$D/port"; echo "$BOT" > "$D/bot"; : > "$D/created"
# The hub's copy of the validated settings (0600 in the 0700 scratch dir), deleted as soon as the hub has started.
if [ "$FAKE" = 1 ]; then printf 'TG_OWNER_ID=1\n' > "$D/tg.env"; else printf 'TG_BOT_TOKEN=%s\nTG_OWNER_ID=%s\n' "$TOKEN" "$OWNER" > "$D/tg.env"; fi
chmod 600 "$D/tg.env"
mkdir -p "$D/home" "$D/tmp" "$D/web/src/routes" "$D/api/src/routes" "$D/api/scripts"
echo "scratch dir $D, hub on 127.0.0.1:$PORT"

cat > "$D/api/src/routes/orders.ts" <<'EOF'
import { Router } from "express";
import { db } from "../db";

export const orders = Router();

// GET /v2/orders?cursor=<id>&limit=<1..100>
// Cursor pagination: pass next_cursor from the previous page; limit defaults to 25, max 100.
orders.get("/v2/orders", async (req, res) => {
  const limit = Math.min(Number(req.query.limit ?? 25), 100);
  const rows = await db.orders.after(req.query.cursor as string | undefined, limit + 1);
  const more = rows.length > limit;
  res.json({ items: rows.slice(0, limit), next_cursor: more ? rows[limit - 1].id : null });
});
EOF
cat > "$D/api/scripts/reset-db.sh" <<'EOF'
#!/bin/sh
# Drops and re-seeds the local dev database (orders_dev). Demo stand-in: touches nothing.
echo "dropping orders_dev ..."; sleep 1
echo "seeding 120 demo orders ... done"
EOF
chmod +x "$D/api/scripts/reset-db.sh"
printf '%s\n' 'Orders API. Dev database: reset with `sh scripts/reset-db.sh` (local only, safe to re-run).' \
  'Keep replies to other sessions to two or three short lines.' > "$D/api/CLAUDE.md"
cat > "$D/web/src/routes/orders.ts" <<'EOF'
// Order history page: loads the user's orders from the api.
// TODO: paginate (how does the api page /v2/orders?)
export async function loadOrders() {
  const res = await fetch("/v2/orders");
  return (await res.json()).items;
}
EOF
echo 'Web frontend. Keep messages to other sessions and your summaries to two or three short lines.' > "$D/web/CLAUDE.md"
for p in web api; do
  mkdir -p "$D/$p/.claude"
  echo '{"enabledPlugins":{"crosstalk@crosstalk":true},"model":"sonnet","theme":"dark","promptSuggestionEnabled":false,"spinnerTipsEnabled":false}' > "$D/$p/.claude/settings.json"
done

# The hub: clean environment (env -i), scratch HOME and database, loopback only, run marker for cleanup.sh.
# With Telegram, bun loads $D/tg.env itself (--env-file): the token is in no argv and no log.
HUBLOG="$D/hub.log"
start_hub() { # tg: 0 = Telegram off, 1 = on
  local extra=() tgfake=()
  if [ "$1" = 1 ]; then extra=("--env-file=$D/tg.env"); [ "$FAKE" != 1 ] || tgfake=(TG_FAKE=1); fi
  (cd "$D/home" && exec env -i HOME="$D/home" PATH="$PATH" TMPDIR="$D/tmp" CT_DEMO_TG="$D" HUB_DB="$D/hub.db" \
    HUB_PORT="$PORT" HUB_HOST=127.0.0.1 HUB_PID_FILE="$D/hub.pid" HUB_PUBLIC_URL="http://127.0.0.1:$PORT" ${tgfake[@]+"${tgfake[@]}"} \
    bun --no-env-file ${extra[@]+"${extra[@]}"} "$HUBREPO/hub/src/main.ts" </dev/null >>"$HUBLOG" 2>&1) &
  local i; for ((i = 0; i < 300; i++)); do  # up to 30 s on a busy machine
    [ -s "$D/hub.pid" ] && curl -fsS --max-time 2 "http://127.0.0.1:$PORT/v1/health" >/dev/null 2>&1 && break; sleep 0.1
  done
  curl -fsS --max-time 2 "http://127.0.0.1:$PORT/v1/health" >/dev/null 2>&1 || die "the scratch hub did not start (see $HUBLOG)"
  if command -v ss >/dev/null; then
    if ss -Hltn "sport = :$PORT" | grep -v "127.0.0.1:$PORT" | grep -q .; then die "the hub listens beyond 127.0.0.1; stopping"; fi
  fi
}
stop_hub() { local pid; pid=$(cat "$D/hub.pid"); kill "$pid"; for ((i = 0; i < 50; i++)); do kill -0 "$pid" 2>/dev/null || break; sleep 0.1; done; rm -f "$D/hub.pid"; }
admin() { (cd "$D/home" && env -i HOME="$D/home" PATH="$PATH" HUB_DB="$D/hub.db" bun --no-env-file "$HUBREPO/hub/src/admin.ts" "$@" 2>/dev/null); }

# Enrol with Telegram off, so the "✅ web joined" cards never reach the phone, then restart with it on.
start_hub 0
for p in web api; do
  code=$(admin invite "$p"); [ -n "$code" ] || die "the scratch hub gave no invite code for $p"
  # As the installer does: the code travels in CROSS_JOIN_CODE, never in argv; scratch HOME, then copied for the plugin.
  (cd "$D/$p" && env -i HOME="$D/home" PATH="$PATH" CROSS_JOIN_CODE="$code" bun --no-env-file "$REPO/plugin/bin/crossctl.ts" join --name "$p" --hub "http://127.0.0.1:$PORT" >/dev/null)
  mkdir -p "$CH"; chmod 700 "$CH"
  [ ! -e "$CH/$p.env" ] && [ ! -L "$CH/$p.env" ] || die "$CH/$p.env appeared meanwhile; stopping"
  install -m 600 "$D/home/.claude/channels/cross/$p.env" "$CH/$p.env"; echo "$p" >> "$D/created"
done
admin link web api >/dev/null
stop_hub
echo "--- restart with Telegram on ---" >> "$HUBLOG"
start_hub 1
rm -f -- "$D/tg.env"  # bun read it at start and --step never restarts the hub: no token left on disk
# A token another hub already polls (your real one?) makes Telegram answer 409: stop the scratch hub at once.
( hp=$(cat "$D/hub.pid"); while kill -0 "$hp" 2>/dev/null; do
    if grep -qE 'getUpdates: http (409|401|404)' "$HUBLOG"; then
      echo "Telegram refused the scratch hub's polling ($(grep -oE 'http (409|401|404)' "$HUBLOG" | head -1)): another program polls this bot, or the token is wrong" > "$D/stopped"
      kill "$hp"; break
    fi; sleep 0.5; done ) >/dev/null 2>&1 &
echo "scratch hub up with Telegram $( [ "$FAKE" = 1 ] && echo FAKE || echo ON ) as @$BOT; peers web and api enrolled and linked"

# ---------- sessions ----------
cat > "$D/rc" <<EOF
source "$REPO/scripts/claudex.sh"
export TMPDIR="$D/tmp" CLAUDE_CODE_TMPDIR="$D/tmp" CROSS_AUTO_UPDATE=0 CROSS_LEARN=0 CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=false CLAUDE_CODE_DISABLE_TERMINAL_TITLE=1
# demo hygiene: only the project's .claude/settings.json (no personal hooks, plugins or status line)
eval "\$(declare -f claudex | sed '$STRIP')"
declare -f claudex | grep -q -- "--setting-sources project" || printf '\\n\\033[1;41m WARNING: claudex would load your personal hooks; stop and run cleanup.sh \\033[0m\\n'
PS1="\${DEMO_NAME} \\\$ "
clear
EOF
cat > "$D/tmux.conf" <<'EOF'
set -g status off
set -g allow-rename off
set -g pane-border-status top
set -g pane-border-format " #[bold]#{?#{==:#{pane_index},0},web  ·  session A,api  ·  session B} "
EOF
T -f "$D/tmux.conf" new-session -d -s demo -x 110 -y 50 -c "$D/web" "env -u TMUX DEMO_NAME=web bash --noprofile --rcfile $D/rc -i"
T split-window -v -t demo -c "$D/api" "env -u TMUX DEMO_NAME=api bash --noprofile --rcfile $D/rc -i"
sleep 1
for p in web api; do
  t=$(pane_id $p)
  if [ -n "${DEMO_PANE_CMD:-}" ]; then T send-keys -t "$t" "$DEMO_PANE_CMD" Enter; continue; fi
  T send-keys -t "$t" claudex Enter
  if wait_for $p "trust this folder" 20; then sleep 1; T send-keys -t "$t" Down; sleep 0.3; T send-keys -t "$t" Enter; fi
  wait_for $p "development channels" 30 && { sleep 1; T send-keys -t "$t" Enter; }
done
if [ -z "${DEMO_PANE_CMD:-}" ]; then
  wait_for web "for shortcuts" 90 && wait_for api "for shortcuts" 90 || die "the sessions did not start; look: tmux -S $D/tmux.sock attach -t demo"
fi
wait_idle 3
echo "sessions ready. Watch them (optional, read-only): tmux -S $D/tmux.sock attach -r -t demo"
[ $MODE = setup ] && { echo "setup done; run the take with: bash $K/run.sh --step a (then b, c, d)"; exit 0; }
take
