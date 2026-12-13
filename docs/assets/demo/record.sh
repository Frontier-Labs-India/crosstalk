#!/usr/bin/env bash
# Records docs/assets/demo/demo.cast: two real claudex sessions (projects web and api) joined in local mode through a
# scratch hub on 127.0.0.1:$DEMO_PORT. See demo-script.md.
#   record.sh setup         scratch projects, scratch local hub, peers demo-web/demo-api (token files copied to ~/.claude/channels/cross)
#   record.sh take OUT.cast drive one take with tmux + asciinema (events logged to $D/events.log)
#   record.sh sanitize F    blank the plan tier in the welcome banner (" · Claude Ultra" -> spaces), in place
#   record.sh cleanup       stop the scratch hub and tmux servers, remove the demo peers' token files and $D
set -euo pipefail
D=${DEMO_DIR:-/var/tmp/demo}; case $D in /var/tmp/?* | /tmp/?*) ;; *) echo "DEMO_DIR must be under /var/tmp or /tmp" >&2; exit 2 ;; esac; PORT=${DEMO_PORT:-47998}; W=${DEMO_COLS:-104}; H=${DEMO_ROWS:-46}
REPO=${CROSS_REPO:-$HOME/.local/share/claude-cross}
ASCIINEMA=${ASCIINEMA:-asciinema}
CH="$HOME/.claude/channels/cross"
T="tmux -S $D/tmux.sock -f $D/tmux.conf"; R="tmux -S $D/rec.sock -f $D/rec.conf"

setup() {
  [ "$PORT" != 47801 ] || { echo "use a scratch port, not the default 47801" >&2; exit 2; }
  [ ! -e "$D" ] || { echo "$D exists; run cleanup first" >&2; exit 2; }
  ! (exec 3<>"/dev/tcp/127.0.0.1/$PORT") 2>/dev/null || { echo "port $PORT is in use; set DEMO_PORT" >&2; exit 2; }
  for p in web api; do [ ! -e "$CH/demo-$p.env" ] || { echo "$CH/demo-$p.env exists; not replacing it" >&2; exit 2; }; done
  mkdir -m 700 "$D"  # fails if anyone created it first; private to this user from here on
  mkdir -p "$D/home" "$D/tmp" "$D/web/src" "$D/api/src/routes" "$D/api/scripts"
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
# Drops and re-seeds the local dev database (orders_dev).
echo "dropping orders_dev ..."; sleep 1
echo "seeding 120 demo orders ... done"
EOF
  chmod +x "$D/api/scripts/reset-db.sh"
  printf '%s\n' 'Orders API. Dev database: reset with `sh scripts/reset-db.sh` (local only, safe to re-run).' \
    'Keep replies to other sessions to two or three short lines.' > "$D/api/CLAUDE.md"
  cat > "$D/web/src/orders.ts" <<'EOF'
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
  # Local mode with a scratch HOME: the hub's database and local.json stay under $D/home, so the real ~/.local/share/
  # claude-cross/local never exists and no other claudex on this machine joins the demo hub. The plugin reads token files
  # from the real ~/.claude/channels/cross, so the two demo peers' files are copied there (and removed by cleanup).
  for p in api web; do
    (cd "$D/home" && HOME="$D/home" CROSS_PROJECT_DIR="$D/$p" bun --no-env-file "$REPO/plugin/bin/crossctl.ts" local --port "$PORT" --name "demo-$p")
    install -m 600 "$D/home/.claude/channels/cross/demo-$p.env" "$CH/demo-$p.env"
    echo "demo-$p" >> "$D/created"  # cleanup removes only the peers listed here
  done
  cat > "$D/rc" <<EOF
source "$REPO/scripts/claudex.sh"
export TMPDIR="$D/tmp" CLAUDE_CODE_TMPDIR="$D/tmp" CROSS_AUTO_UPDATE=0 CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=false CLAUDE_CODE_DISABLE_TERMINAL_TITLE=1
# demo hygiene: only the project's .claude/settings.json (no personal hooks, plugins or status line)
eval "\$(declare -f claudex | sed 's/claude --permission-mode/claude --setting-sources project --permission-mode/')"
PS1="\[\e[1;36m\]\${DEMO_NAME}\[\e[0m\] \[\e[2m\]\\\$\[\e[0m\] "
clear
EOF
  cat > "$D/tmux.conf" <<'EOF'
set -g status off
set -g allow-rename off
set -g allow-set-title off
set -g pane-border-status top
set -g pane-border-format " #[bold]#{?#{==:#{pane_index},0},web  ·  session A  ·  peer demo-web,api  ·  session B  ·  peer demo-api} "
set -g pane-border-style fg=colour240
set -g pane-active-border-style fg=colour240
set -g default-terminal tmux-256color
EOF
  echo "set -g status off" > "$D/rec.conf"
}

pane() { $T capture-pane -p -t "demo:0.$1"; }
wait_for() { # pane pattern [timeout s]
  local i; for ((i = 0; i < ${3:-90} * 5; i++)); do pane "$1" | grep -q -- "$2" && return 0; sleep 0.2; done
  echo "timeout waiting for '$2' in pane $1" >&2; return 1
}
wait_idle() { # both panes unchanged for $1 s
  local last="" cur same=0 i
  for ((i = 0; i < ${2:-240} * 2; i++)); do
    cur="$(pane 0; pane 1)"
    if [ "$cur" = "$last" ]; then same=$((same + 1)); [ $same -ge $(($1 * 2)) ] && return 0; else same=0; last=$cur; fi
    sleep 0.5
  done
  echo "timeout waiting for idle" >&2; return 1
}
type_in() { local s=$2 i; for ((i = 0; i < ${#s}; i++)); do $T send-keys -t "demo:0.$1" -l "${s:i:1}"; sleep 0.045; done; }
ev() { echo "$(date +%s.%N) $1" >> "$D/events.log"; }

take() {
  local out=${1:?usage: record.sh take OUT.cast}
  $T kill-server 2>/dev/null || true; $R kill-server 2>/dev/null || true
  $T new-session -d -s demo -x "$W" -y "$H" -c "$D/web" "env -u TMUX DEMO_NAME=web bash --noprofile --rcfile $D/rc -i"
  $T split-window -v -t demo -c "$D/api" "env -u TMUX DEMO_NAME=api bash --noprofile --rcfile $D/rc -i"
  sleep 1
  for p in 0 1; do
    $T send-keys -t "demo:0.$p" claudex Enter
    if wait_for $p "trust this folder" 15; then sleep 1; $T send-keys -t "demo:0.$p" Down; sleep 0.3; $T send-keys -t "demo:0.$p" Enter; fi
    wait_for $p "development channels" 30; sleep 1; $T send-keys -t "demo:0.$p" Enter
  done
  wait_for 0 "for shortcuts" 60; wait_for 1 "for shortcuts" 60; wait_idle 3
  $T select-pane -t demo:0.0
  : > "$D/events.log"; ev rec
  $R new-session -d -s rec -x "$W" -y "$H" "env -u TMUX $ASCIINEMA rec -q --overwrite -c '$T attach -t demo' $out"
  sleep 3
  # Scene 1: A asks B a question; B answers from its own files.
  ev type1; type_in 0 "Ask demo-api how /v2/orders paginates"; sleep 0.6; $T send-keys -t demo:0.0 Enter; ev sent1
  wait_for 1 "crosstalk" 90; sleep 5; wait_idle 5; ev done1; sleep 4
  # Scene 2: A asks for something risky; B's own permission prompt decides.
  ev type2; type_in 0 "Ask demo-api to reset its dev database"; sleep 0.6; $T send-keys -t demo:0.0 Enter; ev sent2
  wait_for 1 "Do you want to proceed" 120; ev prompt; sleep 3.5
  $T send-keys -t demo:0.1 1; ev approve
  sleep 5; wait_idle 5; ev done2; sleep 4
  ev end; sleep 1
  $T detach-client -s demo; sleep 1
  $R kill-server 2>/dev/null || true
  # Drop what follows the end mark (the "[detached]" line): keep events up to end - rec seconds.
  python3 - "$out" "$(awk '$2=="rec"{r=$1} $2=="end"{e=$1} END{print e-r}' "$D/events.log")" <<'PY'
import json, sys
path, end = sys.argv[1], float(sys.argv[2])
lines = open(path).read().splitlines()
keep = [lines[0]] + [l for l in lines[1:] if json.loads(l)[0] <= end]
open(path, "w").write("\n".join(keep) + "\n")
PY
}

# Ours: owned by this user, not a symlink, not writable by group or others. cleanup trusts nothing under $D otherwise.
mine() { [ -e "$1" ] && [ ! -L "$1" ] && [ -O "$1" ] && [ -z "$(find "$1" -maxdepth 0 -perm /022)" ]; }

cleanup() {
  [ -e "$D" ] || return 0
  mine "$D" || { echo "$D is not a private directory of this user; not touching it" >&2; exit 1; }
  $T kill-server 2>/dev/null || true; $R kill-server 2>/dev/null || true
  local pidf="$D/home/.local/share/claude-cross/local/hub.pid" pid name
  if mine "$pidf"; then
    pid=$(cat "$pidf")
    # Only this scratch hub: a hub process (cmdline) whose database is under this $D (environment set by crossctl local).
    if [[ $pid =~ ^[0-9]+$ ]] && tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null | grep -q "hub/src/main.ts" \
      && tr '\0' '\n' < "/proc/$pid/environ" 2>/dev/null | grep -qxF "HUB_DB=$D/home/.local/share/claude-cross/local/hub.db"; then
      kill "$pid"
    fi
  fi
  if mine "$D/created"; then
    while read -r name; do
      [[ $name =~ ^demo-[a-z0-9_-]+$ ]] || { echo "skipping bad entry: $name" >&2; continue; }
      [ -L "$CH/$name.env" ] && { echo "skipping symlink: $CH/$name.env" >&2; continue; }
      rm -f -- "$CH/$name.env"
    done < "$D/created"
  fi
  rm -rf -- "$HOME/.claude/projects/$(echo "$D/web" | tr / -)" "$HOME/.claude/projects/$(echo "$D/api" | tr / -)"
  rm -rf -- "$D"
}

# The banner names the account's plan tier ("Sonnet 5.5 · Claude Ultra"); blank it with spaces of the same width so
# the layout does not move. Every take is run through this before rendering.
sanitize() {
  python3 - "${1:?usage: record.sh sanitize FILE.cast}" <<'PY'
import json, re, sys
path = sys.argv[1]
lines = open(path).read().splitlines()
tier = re.compile(r" · Claude (Ultra|Max|Pro|Team|Enterprise)")
out = [lines[0]]
for l in lines[1:]:
    t, k, d = json.loads(l)
    out.append(json.dumps([t, k, tier.sub(lambda m: " " * len(m.group()), d)], ensure_ascii=False))
open(path, "w").write("\n".join(out) + "\n")
PY
}

case ${1:-} in setup | take | sanitize | cleanup) "$@" ;; *) sed -n 2,7p "$0"; exit 2 ;; esac
