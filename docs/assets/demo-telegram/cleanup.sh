#!/usr/bin/env bash
# Stops what run.sh started and deletes its scratch dir. Usage: cleanup.sh [SCRATCH_DIR]
# Without an argument it reads the dir from ~/.crosstalk-demo/current (written by run.sh).
# Touches only: the scratch hub (pid file in the dir, cmdline runs hub/src/main.ts, environment carries this dir's
# HUB_DB and CT_DEMO_TG marker), the private tmux server on the dir's socket, the peer files web.env/api.env listed in
# the dir that point at this run's port, the two demo transcripts, and the dir itself. Never follows symlinks.
set -euo pipefail
PTR="$HOME/.crosstalk-demo/current"
D=${1:-}
if [ -z "$D" ]; then
  [ -f "$PTR" ] && [ ! -L "$PTR" ] || { echo "no scratch dir given and no $PTR; nothing to clean"; exit 0; }
  D=$(head -n 1 "$PTR")
fi
D=${D%/}
# Only a direct child of /var/tmp or /tmp named ct-demo-tg-* (no intermediate dir another user could swap), no .. or odd chars.
case $D in /var/tmp/ct-demo-tg-* | /tmp/ct-demo-tg-*) ;; *) echo "refusing $D: not /var/tmp/ct-demo-tg-* or /tmp/ct-demo-tg-*" >&2; exit 2 ;; esac
rest=${D#/var/tmp/}; rest=${rest#/tmp/}
case $rest in */*) echo "refusing $D: only a direct child of /var/tmp or /tmp" >&2; exit 2 ;; esac
case $D in *..* | *[!A-Za-z0-9/._-]*) echo "refusing $D: unexpected characters" >&2; exit 2 ;; esac
case ${D##*/} in ct-demo-tg-?*) ;; *) echo "refusing $D: the last component must be ct-demo-tg-*" >&2; exit 2 ;; esac
[ -e "$D" ] || { echo "$D is already gone"; rm -f -- "$PTR"; exit 0; }
# No symlink anywhere on the path: the resolved path must be the given one (macOS resolves /tmp to /private/tmp).
real=$(cd -P -- "$D" 2>/dev/null && pwd -P) || real=""
[ "$real" = "$D" ] || [ "$real" = "/private$D" ] || { echo "refusing $D: the path goes through a symlink" >&2; exit 1; }

# Ours: owned by this user, not a symlink, not writable by group or others. Nothing under $D is trusted otherwise.
mine() { [ -e "$1" ] && [ ! -L "$1" ] && [ -O "$1" ] && [ -z "$(find "$1" -maxdepth 0 \( -perm -020 -o -perm -002 \))" ]; }
mine "$D" || { echo "$D is not a private directory of this user; not touching it" >&2; exit 1; }

# 1. tmux server on this dir's socket (the claudex sessions die with it).
if [ -S "$D/tmux.sock" ] && [ ! -L "$D/tmux.sock" ] && [ -O "$D/tmux.sock" ]; then tmux -S "$D/tmux.sock" kill-server 2>/dev/null || true; fi

# 2. The scratch hub, only if cmdline and environment both say it is this run's (/proc on Linux, ps eww on macOS).
ours() {
  if [ -r "/proc/$1/environ" ]; then
    tr '\0' ' ' < "/proc/$1/cmdline" | grep -q "hub/src/main.ts" \
      && tr '\0' '\n' < "/proc/$1/environ" | grep -qxF "HUB_DB=$D/hub.db" \
      && tr '\0' '\n' < "/proc/$1/environ" | grep -qxF "CT_DEMO_TG=$D"
  else
    local l; l=$(ps eww -o command= -p "$1" 2>/dev/null) || return 1
    case $l in *hub/src/main.ts*" HUB_DB=$D/hub.db "*) ;; *) return 1 ;; esac
    case "$l " in *" CT_DEMO_TG=$D "*) ;; *) return 1 ;; esac
  fi
}
if mine "$D/hub.pid"; then
  pid=$(head -c 20 "$D/hub.pid")
  if [[ $pid =~ ^[0-9]+$ ]] && ours "$pid"; then
    kill "$pid" 2>/dev/null || true
    for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$pid" 2>/dev/null || break; sleep 0.2; done
  fi
fi

# 3. Peer files this run installed: only web/api, only regular files of ours, only if they point at this run's port.
CH="$HOME/.claude/channels/cross"
port=""; if mine "$D/port"; then port=$(head -c 6 "$D/port"); fi
if [[ $port =~ ^[0-9]+$ ]] && mine "$D/created"; then
  while read -r name; do
    case $name in web | api) ;; *) echo "skipping bad entry: $name" >&2; continue ;; esac
    f="$CH/$name.env"
    [ -L "$f" ] && { echo "skipping symlink: $f" >&2; continue; }
    [ -f "$f" ] && [ -O "$f" ] || continue
    if grep -qxF "CROSS_HUB=ws://127.0.0.1:$port/v1/ws" "$f"; then rm -f -- "$f"; else echo "keeping $f: not this run's hub" >&2; fi
  done < "$D/created"
fi

# 4. The two demo transcripts Claude Code wrote, and the dir.
for p in web api; do rm -rf -- "$HOME/.claude/projects/$(printf '%s' "$D/$p" | tr '/._' '---')"; done
rm -rf -- "$D"
if [ -f "$PTR" ] && [ ! -L "$PTR" ] && [ "$(head -n 1 "$PTR")" = "$D" ]; then rm -f -- "$PTR"; fi
echo "cleaned $D"
