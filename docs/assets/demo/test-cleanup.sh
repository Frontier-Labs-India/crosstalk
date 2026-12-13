#!/usr/bin/env bash
# Runs record.sh cleanup against fake demo dirs with hostile contents, all under /var/tmp/ct-scratch (HOME included),
# and checks that nothing outside the demo dir is touched. Usage: test-cleanup.sh
set -uo pipefail
S=/var/tmp/ct-scratch/cleanup-test; REC="$(cd "$(dirname "$0")" && pwd)/record.sh"
rm -rf -- "$S"; mkdir -p "$S/home/.claude/channels/cross"; CH="$S/home/.claude/channels/cross"
fail=0; ok() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fail=1; fi; }
run() { HOME="$S/home" DEMO_DIR="$1" "$REC" cleanup >/dev/null 2>&1; }
fakehub() { env ${1:+HUB_DB=$1} bash -c 'exec -a "bun hub/src/main.ts" sleep 300' >/dev/null 2>&1 & echo $!; }
hubdb() { echo "$1/home/.local/share/claude-cross/local/hub.db"; }

# 1. Hostile entries in a private demo dir.
D="$S/demo1"; mkdir -m 700 "$D"; mkdir -p "$D/home/.local/share/claude-cross/local"
echo victim > "$S/victim"; echo victim > "$S/home/.claude/channels/x.env"; echo target > "$S/target"
ln -s "$S/target" "$CH/demo-link.env"; echo real > "$CH/demo-real.env"
printf '%s\n' '../x' 'demo-../../victim' 'demo-a/b' '../../victim' 'demo-link' 'demo-real' > "$D/created"
stranger=$(fakehub)                    # a "hub" without this demo's HUB_DB
echo "$stranger" > "$D/home/.local/share/claude-cross/local/hub.pid"
run "$D"
ok "victim outside kept" '[ -f "$S/victim" ]'
ok "x.env kept" '[ -f "$S/home/.claude/channels/x.env" ]'
ok "symlink entry skipped, target kept" '[ -L "$CH/demo-link.env" ] && [ -f "$S/target" ]'
ok "listed real peer removed" '[ ! -e "$CH/demo-real.env" ]'
ok "process without this demo's HUB_DB not killed" 'kill -0 "$stranger" 2>/dev/null'
ok "demo dir removed" '[ ! -e "$D" ]'
kill "$stranger" 2>/dev/null

# 2. The demo's own hub (cmdline and HUB_DB match) is killed.
D="$S/demo2"; mkdir -m 700 "$D"; mkdir -p "$D/home/.local/share/claude-cross/local"
own=$(fakehub "$(hubdb "$D")"); sleep 0.3
echo "$own" > "$D/home/.local/share/claude-cross/local/hub.pid"
run "$D"; sleep 0.3
ok "own hub killed" '! kill -0 "$own" 2>/dev/null'
wait "$own" 2>/dev/null

# 3. A foreign-owned demo dir is refused as a whole.
D="$S/demo3"; mkdir -m 700 "$D"; echo demo-keep > "$D/created"; echo keep > "$CH/demo-keep.env"
chown nobody "$D" 2>/dev/null || echo "skip foreign-owned case (needs root)"
if [ ! -O "$D" ]; then
  run "$D"; ok "foreign-owned dir refused" '[ -d "$D" ] && [ -f "$CH/demo-keep.env" ]'
  chown "$(id -u)" "$D"
fi

# 4. A group/world-writable demo dir is refused.
D="$S/demo4"; mkdir -m 777 "$D"; chmod 777 "$D"; echo demo-keep > "$D/created"
run "$D"; ok "world-writable dir refused" '[ -d "$D" ] && [ -f "$CH/demo-keep.env" ]'

# 5. A world-writable created list is ignored (the dir is still removed).
D="$S/demo5"; mkdir -m 700 "$D"; echo demo-keep > "$D/created"; chmod 666 "$D/created"
run "$D"; ok "writable created list ignored" '[ -f "$CH/demo-keep.env" ]'

# 6. DEMO_DIR outside /var/tmp or /tmp is refused.
ok "DEMO_DIR=/etc refused" '! HOME="$S/home" DEMO_DIR=/etc "$REC" cleanup 2>/dev/null'

rm -rf -- "$S"
[ $fail = 0 ] && echo "all passed" || { echo "FAILED"; exit 1; }
