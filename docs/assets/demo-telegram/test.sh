#!/usr/bin/env bash
# Checks the kit's guards without Telegram, a phone or a real claudex. Everything happens in one private dir
# (mktemp -d under /var/tmp, HOME included) plus the ct-demo-tg-* dirs this test creates directly under /var/tmp
# (cleanup.sh accepts nothing else); all are removed at the end. Usage: test.sh  (FFMPEG=/path for the post.sh part)
set -uo pipefail
K="$(cd "$(dirname "$0")" && pwd)"
S=$(mktemp -d /var/tmp/ct-demo-test-XXXXXX); MINE="$S/mine"; : > "$MINE"
bye() {
  [ -n "${TGPID:-}" ] && kill "$TGPID" 2>/dev/null
  while read -r d; do case $d in /var/tmp/telegram-demo-??????) [ -d "$d" ] && [ ! -L "$d" ] && rm -rf -- "$d"; continue ;; esac; case $d in /var/tmp/ct-demo-tg-*) [ -L "$d" ] && rm -f -- "$d"; [ -d "$d" ] && { chmod -R u+rwx "$d" 2>/dev/null; rm -rf -- "$d"; } ;; esac; done < "$MINE"
  rm -rf -- "$S"
}
trap bye EXIT
export TMPDIR="$S"  # post.sh --check puts its contact sheets in a mktemp dir under TMPDIR
export HOME="$S/home"; CH="$HOME/.claude/channels/cross"; mkdir -p "$CH"
fail=0; ok() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fail=1; return 1; fi; }
clean() { "$K/cleanup.sh" "$@" >/dev/null 2>&1; }
fakehub() { env -i ${1:+HUB_DB=$1/hub.db} ${2:+CT_DEMO_TG=$2} bash -c 'exec -a "bun hub/src/main.ts" sleep 300' >/dev/null 2>&1 & echo $!; }
mkd() { local d; d=$(mktemp -d /var/tmp/ct-demo-tg-tXXXXXX); echo "$d" >> "$MINE"; echo "$d"; }
peer() { printf 'CROSS_HUB=ws://127.0.0.1:%s/v1/ws\nCROSS_TOKEN=x\n' "$2" > "$CH/$1.env"; }

echo "== cleanup.sh"
# 1. Hostile entries in a private scratch dir.
D=$(mkd); echo 47996 > "$D/port"
echo victim > "$S/victim"; echo target > "$S/target"
peer api 47996; ln -s "$S/target" "$CH/web.env"; peer vps-test-a 443
printf '%s\n' '../victim' 'vps-test-a' 'web' 'api' 'api/../../victim' > "$D/created"
stranger=$(fakehub "$D")                   # right HUB_DB, no CT_DEMO_TG marker
echo "$stranger" > "$D/hub.pid"
clean "$D"
ok "victim outside kept" '[ -f "$S/victim" ]'
ok "unlisted-name peer file kept (vps-test-a)" '[ -f "$CH/vps-test-a.env" ]'
ok "symlinked web.env skipped, target kept" '[ -L "$CH/web.env" ] && [ -f "$S/target" ]'
ok "listed api.env on this port removed" '[ ! -e "$CH/api.env" ]'
ok "process without the run marker not killed" 'kill -0 "$stranger" 2>/dev/null'
ok "scratch dir removed" '[ ! -e "$D" ]'
kill "$stranger" 2>/dev/null; rm -f "$CH/web.env"

# 2. A listed peer file pointing at another hub is kept.
D=$(mkd); echo 47996 > "$D/port"; echo web > "$D/created"; peer web 47801
clean "$D"; ok "web.env of another hub kept" '[ -f "$CH/web.env" ]'; rm -f "$CH/web.env"

# 3. The run's own hub (cmdline, HUB_DB and marker match) is killed.
D=$(mkd); own=$(fakehub "$D" "$D"); sleep 0.3; echo "$own" > "$D/hub.pid"
clean "$D"; sleep 0.3; ok "own hub killed" '! kill -0 "$own" 2>/dev/null'; wait "$own" 2>/dev/null

# 4. Refusals: world-writable dir, foreign-owned dir, symlinked dir, wrong place or name.
D=$(mkd); chmod 777 "$D"; echo web > "$D/created"; echo 1 > "$D/port"; peer web 1
clean "$D"; ok "world-writable dir refused" '[ -d "$D" ] && [ -f "$CH/web.env" ]'; chmod 700 "$D"; rm -f "$CH/web.env"
D=$(mkd)
if chown nobody "$D" 2>/dev/null && [ ! -O "$D" ]; then
  clean "$D"; ok "foreign-owned dir refused" '[ -d "$D" ]'; chown "$(id -u)" "$D"
else echo "skip foreign-owned case (needs root)"; fi
mkdir -m 700 "$S/real"; echo keep > "$S/real/keep"; L=$(mktemp -u /var/tmp/ct-demo-tg-lXXXXXX); ln -s "$S/real" "$L"; echo "$L" >> "$MINE"
clean "$L"; ok "symlinked dir refused, target kept" '[ -f "$S/real/keep" ]'
clean "$L/"; ok "symlinked dir with trailing slash refused" '[ -f "$S/real/keep" ] && [ -L "$L" ]'
mkdir -m 700 "$S/ct-demo-tg-nested"
clean "$S/ct-demo-tg-nested"; ok "nested dir refused (direct children of /tmp or /var/tmp only)" '[ -d "$S/ct-demo-tg-nested" ]'
D=$(mkd); mkdir -m 700 "$D/ct-demo-tg-b"; echo keep > "$D/ct-demo-tg-b/keep"
clean "$D/ct-demo-tg-b"; ok "nested /var/tmp/ct-demo-tg-a/ct-demo-tg-b refused" '[ -f "$D/ct-demo-tg-b/keep" ]'
D=$(mkd); mkdir -m 700 "$D/home"; echo keep > "$D/home/keep"
clean "$D/home"; ok "a subdirectory of a scratch dir refused" '[ -f "$D/home/keep" ]'
clean "$D/"; ok "trailing slash on a real scratch dir works" '[ ! -e "$D" ]'
ok "/etc refused" '! "$K/cleanup.sh" /etc/claude-cross 2>/dev/null'
ok "/var/tmp dir with another name refused" '! "$K/cleanup.sh" "$S/real" 2>/dev/null && [ -d "$S/real" ]'
ok ".. refused" '! "$K/cleanup.sh" "/var/tmp/ct-demo-tg-x/../ct-demo-test" 2>/dev/null'

# 5. The pointer file is used when no dir is given, and removed with the dir.
D=$(mkd); mkdir -p "$HOME/.crosstalk-demo"; echo "$D" > "$HOME/.crosstalk-demo/current"
clean; ok "pointer: dir removed" '[ ! -e "$D" ] && [ ! -e "$HOME/.crosstalk-demo/current" ]'
rm -rf -- "$HOME/.crosstalk-demo"
count() { ls -A /var/tmp | grep -c '^ct-demo-tg-' || true; }

echo "== run.sh --rehearse"
before=$(count)
out=$("$K/run.sh" --rehearse </dev/null 2>&1); rc=$?
ok "rehearse exits 0 without a bot file" '[ $rc = 0 ]'
ok "rehearse prints the cues" 'grep -q "TAP ALLOW NOW" <<<"$out" && grep -q "send /invite" <<<"$out" && grep -q "send /peers" <<<"$out"'
ok "rehearse creates nothing" '[ ! -e "$HOME/.crosstalk-demo" ] && [ "$(count)" = "$before" ]'

echo "== run.sh refusals (all before any network call; a dead proxy catches a slip)"
export https_proxy=http://127.0.0.1:9 HTTPS_PROXY=http://127.0.0.1:9
TOK="123456789:AAH$(printf 'x%.0s' $(seq 1 33))"
B="$HOME/.crosstalk-demo/bot.env"; mkdir -p -m 700 "$HOME/.crosstalk-demo"
ALL="$S/all-output"; : > "$ALL"
r() { out=$(CROSS_REPO="$K/../../.." "$K/run.sh" "$@" <"${IN:-/dev/null}" 2>&1); rc=$?; printf '%s\n' "$out" >> "$ALL"; }
before=$(count)
r; ok "missing bot file refused" '[ $rc != 0 ] && grep -q "does not exist" <<<"$out"'
printf 'TG_BOT_TOKEN=%s\nTG_OWNER_ID=4242\n' "$TOK" > "$B"; chmod 644 "$B"
r; ok "mode 0644 refused" '[ $rc != 0 ] && grep -q "0600" <<<"$out"'
chmod 600 "$B"; ln -s "$B" "$S/link.env"
r --bot-file "$S/link.env"; ok "symlinked bot file refused" '[ $rc != 0 ] && grep -q symlink <<<"$out"'
printf 'HUB_DB=/var/lib/claude-cross/hub.db\n' >> "$B"
r; ok "extra line refused, by number only" '[ $rc != 0 ] && grep -q "line(s) 3" <<<"$out" && ! grep -q "var/lib" <<<"$out"'
printf 'TG_BOT_TOKEN=%s\n' "$TOK" > "$B"
r; ok "missing owner id refused" '[ $rc != 0 ] && grep -q "TG_OWNER_ID" <<<"$out"'
printf 'TG_OWNER_ID=4242\n' > "$S/owner.env"; chmod 600 "$S/owner.env"; peer web 443
r --owner-file "$S/owner.env"; ok "existing web.env refused" '[ $rc != 0 ] && grep -q "web.env exists" <<<"$out" && [ -f "$CH/web.env" ]'
rm -f "$CH/web.env"
DEMO_PORT=47801 r --owner-file "$S/owner.env"; ok "port 47801 refused" '[ $rc != 0 ] && grep -q "scratch port" <<<"$out"'
DEMO_BASE=/var/tmp/../etc r --owner-file "$S/owner.env"; ok "DEMO_BASE with .. refused" '[ $rc != 0 ] && grep -q DEMO_BASE <<<"$out"'
DEMO_BASE=/etc r --owner-file "$S/owner.env"; ok "DEMO_BASE outside /var/tmp refused" '[ $rc != 0 ] && grep -q DEMO_BASE <<<"$out"'
DEMO_BASE=/var/tmp/sub r --owner-file "$S/owner.env"; ok "DEMO_BASE below /var/tmp refused" '[ $rc != 0 ] && grep -q DEMO_BASE <<<"$out"'
r --bot-file /etc/passwd; ok "a bot file under /etc refused (before it is read)" '[ $rc != 0 ] && grep -q "system file" <<<"$out"'
if [ -e /etc/claude-cross/hub.env ]; then
  r --bot-file /etc/claude-cross/hub.env; ok "the production hub.env refused" '[ $rc != 0 ] && grep -q "system file" <<<"$out"'
fi
chmod 770 "$HOME/.crosstalk-demo"
r --owner-file "$S/owner.env"; ok "group-writable bot file dir refused" '[ $rc != 0 ] && grep -q "directory" <<<"$out"'
chmod 700 "$HOME/.crosstalk-demo"

# getMe against a fake Telegram on loopback (CT_DEMO_TEST_TG_API, loopback only): username retype and the
# production-bot guard (a bot already named "crosstalk" has been driven by a crosstalk hub).
cat > "$S/tg.ts" <<'EOF'
const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
  const first = require("fs").readFileSync(process.env.FIRST!, "utf8").trim();
  return Response.json({ ok: true, result: { id: 1, is_bot: true, first_name: first, username: "ct_demo_test_bot" } });
} });
console.log(s.port);
EOF
echo "Demo bot" > "$S/first"
FIRST="$S/first" bun "$S/tg.ts" > "$S/tgport" & TGPID=$!
for _ in $(seq 1 50); do [ -s "$S/tgport" ] && break; sleep 0.1; done
export CT_DEMO_TEST_TG_API="http://127.0.0.1:$(cat "$S/tgport")"
echo wrong_bot > "$S/answer"
IN="$S/answer" r --owner-file "$S/owner.env"; ok "wrong username retyped: refused, nothing started" '[ $rc != 0 ] && grep -q "@ct_demo_test_bot" <<<"$out" && grep -q "not confirmed" <<<"$out"'
echo crosstalk > "$S/first"; echo ct_demo_test_bot > "$S/answer"
IN="$S/answer" r --owner-file "$S/owner.env"; ok "bot already named crosstalk refused (production-bot guard)" '[ $rc != 0 ] && grep -q "already named" <<<"$out" && ! grep -q "Type the bot username" <<<"$out"'
echo " Crosstalk " > "$S/first"
IN="$S/answer" r --owner-file "$S/owner.env"; ok "name normalised: \" Crosstalk \" refused too" '[ $rc != 0 ] && grep -q "already named" <<<"$out"'
echo crosstalk > "$S/first"; echo other_demo_bot > "$HOME/.crosstalk-demo/known-bot"; chmod 600 "$HOME/.crosstalk-demo/known-bot"
IN="$S/answer" r --owner-file "$S/owner.env"; ok "a remembered bot with another username still trips the guard" '[ $rc != 0 ] && grep -q "already named" <<<"$out"'
echo ct_demo_test_bot > "$HOME/.crosstalk-demo/known-bot"; echo wrong_bot > "$S/answer"
IN="$S/answer" r --owner-file "$S/owner.env"; ok "the remembered demo bot passes the guard without --reuse-bot (reaches the retype)" '[ $rc != 0 ] && grep -q "not confirmed" <<<"$out" && ! grep -q "already named" <<<"$out"'
rm -f "$HOME/.crosstalk-demo/known-bot"
IN="$S/answer" r --owner-file "$S/owner.env" --reuse-bot; ok "--reuse-bot lets a crosstalk-named bot reach the retype" '[ $rc != 0 ] && grep -q "not confirmed" <<<"$out"'
CT_DEMO_TEST_TG_API=https://evil.example IN="$S/answer" r --owner-file "$S/owner.env"; ok "a non-loopback test API refused" '[ $rc != 0 ] && grep -q CT_DEMO_TEST_TG_API <<<"$out"'
kill "$TGPID" 2>/dev/null; TGPID=""; unset CT_DEMO_TEST_TG_API
ok "token never printed (every run above)" '! grep -qF "${TOK#*:}" "$ALL"'
ok "nothing created by refusals" '[ "$(count)" = "$before" ] && [ ! -e "$HOME/.crosstalk-demo/current" ]'
unset https_proxy HTTPS_PROXY

echo "== run.sh setup + director with TG_FAKE and fake sessions (no claudex, no Telegram)"
# Fake session: web forwards each typed line to api over a file; api shows it, and for reset-db shows a permission
# prompt that reads one key: Esc denies, anything else allows (in the real take a phone tap closes the prompt).
cat > "$S/fake.sh" <<'EOF'
bus=$FAKE_BUS
if [ "$DEMO_NAME" = web ]; then while IFS= read -r l; do echo "you: $l"; echo "$l" >> "$bus"; done; fi
n=0; while sleep 0.2; do
  m=$(wc -l < "$bus" 2>/dev/null || echo 0); [ "$m" -gt "$n" ] || continue
  l=$(sed -n "$m p" "$bus"); n=$m; echo "<- crosstalk: $l"
  case $l in *reset-db*) printf 'Bash(sh scripts/reset-db.sh)\nDo you want to proceed?\n'; IFS= read -rsn1 k
    if [ "$k" = $'\e' ]; then echo DENIED; else echo "seeding 120 demo orders ... done"; fi ;; esac
done
EOF
port=47960; while (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; do port=$((port + 1)); done
export FAKE_BUS="$S/bus"; : > "$FAKE_BUS"
out=$(DEMO_TG_FAKE=1 DEMO_PANE_CMD="bash $S/fake.sh" DEMO_PORT=$port CROSS_REPO="$K/../../.." "$K/run.sh" --setup-only </dev/null 2>&1); rc=$?
D=$(head -n 1 "$HOME/.crosstalk-demo/current" 2>/dev/null); [ -z "$D" ] || echo "$D" >> "$MINE"
ok "setup ok" '[ $rc = 0 ] && [ -d "$D" ]' || { echo "$out"; cat "$D/hub.log"; }
hp=$(cat "$D/hub.pid" 2>/dev/null)
ok "hub alive, health on 127.0.0.1" 'kill -0 "$hp" && curl -fsS "http://127.0.0.1:$port/v1/health" >/dev/null'
ok "hub listens on loopback only" '! command -v ss >/dev/null || ! ss -Hltn "sport = :$port" | grep -v "127.0.0.1:$port" | grep -q .'
ok "hub env: scratch db, run marker, no inherited HOME" 'tr "\0" "\n" < /proc/$hp/environ | grep -qxF "HUB_DB=$D/hub.db" && tr "\0" "\n" < /proc/$hp/environ | grep -qxF "CT_DEMO_TG=$D" && tr "\0" "\n" < /proc/$hp/environ | grep -qxF "HOME=$D/home"'
ok "peer files for web and api on this port" 'grep -qxF "CROSS_HUB=ws://127.0.0.1:$port/v1/ws" "$CH/web.env" && grep -qxF "CROSS_HUB=ws://127.0.0.1:$port/v1/ws" "$CH/api.env"'
ok "peer files 0600" '[ -n "$(find "$CH/web.env" "$CH/api.env" -perm 600)" ]'
peers=$(cd "$D/home" && env -i HOME="$D/home" PATH="$PATH" HUB_DB="$D/hub.db" bun --no-env-file "$K/../../../hub/src/admin.ts" peers 2>/dev/null)
ok "web and api enrolled and linked" 'grep -q "^web" <<<"$peers" && grep -q "^api" <<<"$peers" && grep "^web" <<<"$peers" | grep -q api'
ok "the hub loaded its Telegram settings from the scratch copy, which is then deleted (--env-file under env -i)" '[ ! -e "$D/tg.env" ] && grep -q "restart with Telegram on" "$D/hub.log" && ! sed -n "/restart with Telegram on/,\$p" "$D/hub.log" | grep -q "Telegram is off\|Telegram needs both" && kill -0 "$hp"'
ok "demo sessions run with CROSS_LEARN=0 and the hook-strip check" 'grep -q "CROSS_LEARN=0" "$D/rc" && grep -q -- "--setting-sources project" "$D/rc"'
ok "no join notice reached the (fake) bot" '! grep -q "joined" "$D/hub.log"'
ok "a second setup is refused" '! DEMO_TG_FAKE=1 CROSS_REPO="$K/../../.." "$K/run.sh" --setup-only </dev/null >/dev/null 2>&1'
out=$("$K/run.sh" --step b </dev/null 2>&1); rc=$?
ok "step b: question reaches api, /peers cue" '[ $rc = 0 ] && grep -q "send /peers" <<<"$out"' || echo "$out"
out=$("$K/run.sh" --step c --allow-timeout 2 </dev/null 2>&1); rc=$?
ok "step c: no tap -> timeout, denied in the terminal" '[ $rc != 0 ] && grep -q "TIMED OUT" <<<"$out" && tmux -S "$D/tmux.sock" capture-pane -p -t demo:0.1 | grep -q DENIED'
( for _ in $(seq 1 50); do [ "$(tmux -S "$D/tmux.sock" capture-pane -p -S - -t demo:0.1 | grep -c "Do you want to proceed")" = 2 ] && { sleep 0.5; tmux -S "$D/tmux.sock" send-keys -t demo:0.1 1; break; }; sleep 0.2; done ) &
out=$("$K/run.sh" --step c --allow-timeout 20 </dev/null 2>&1); rc=$?; wait
ok "step c: tap -> script output, cue shown" '[ $rc = 0 ] && grep -q "TAP ALLOW NOW" <<<"$out" && grep -q "allowed" <<<"$out"' || echo "$out"
echo "telegram getUpdates: http 409" >> "$D/hub.log"
for _ in $(seq 1 20); do kill -0 "$hp" 2>/dev/null || break; sleep 0.2; done
ok "watchdog: a 409 in hub.log stops the scratch hub" '! kill -0 "$hp" 2>/dev/null && grep -q 409 "$D/stopped"'
out=$("$K/run.sh" --step a </dev/null 2>&1); rc=$?
ok "watchdog: the next cue says STOPPED" '[ $rc != 0 ] && grep -q STOPPED <<<"$out"'
"$K/cleanup.sh" >/dev/null 2>&1
ok "cleanup: hub stopped, peer files and dir gone" '! kill -0 "$hp" 2>/dev/null && [ ! -e "$CH/web.env" ] && [ ! -e "$CH/api.env" ] && [ ! -e "$D" ]'
ok "cleanup: tmux server gone" '! tmux -S "$D/tmux.sock" has-session 2>/dev/null'

echo "== post.sh"
FF=${FFMPEG:-ffmpeg}; skipped=0
if ! command -v "$FF" >/dev/null; then
  skipped=$(sed -n '/^echo "== post.sh"/,$p' "$0" | grep -c '^ *ok "post:'); echo "SKIPPED post.sh: $skipped checks not run (no ffmpeg; set FFMPEG=/path/to/ffmpeg)"
else
  P="$S/post"; mkdir -p "$P"
  "$FF" -hide_banner -loglevel error -f lavfi -i testsrc2=s=390x844:r=30:d=5 -f lavfi -i sine=d=5 -c:v libx264 -preset ultrafast -c:a aac \
    -metadata location="+12.9716+077.5946/" -metadata "com.apple.quicktime.location.ISO6709=+12.9716+077.5946+000.000/" \
    -metadata "com.apple.quicktime.model=iPhone" -metadata creation_time=2026-12-13T10:00:00Z -movflags use_metadata_tags "$P/in.mov"
  for o in a b; do FFMPEG="$FF" "$K/post.sh" "$P/in.mov" --out "$P/$o" --preset iphone --captions "$K/captions.srt" --trim 0.5,2 --trim 3,4.5 --poster-at 1 >/dev/null 2>&1; done
  ok "post: four outputs" '[ -s "$P/a/telegram-demo.mp4" ] && [ -s "$P/a/telegram-demo.webm" ] && [ -s "$P/a/telegram-demo.gif" ] && [ -s "$P/a/telegram-demo-poster.png" ]'
  info() { "$FF" -hide_banner -i "$1" 2>&1 || true; }  # ffmpeg exits 1 without an output file; pipefail must not hide a match
  ok "post: two --trim ranges joined (3.0 s)" 'info "$P/a/telegram-demo.mp4" | grep -q "Duration: 00:00:03.0"'
  ok "post: --preview writes one PNG" 'FFMPEG="$FF" "$K/post.sh" "$P/in.mov" --out "$P/p" --preset android --trim 1,2 --preview 2 >/dev/null 2>&1 && [ -s "$P/p/preview-2.png" ]'
  ok "post: gif <= 1.5 MB" '[ "$(wc -c < "$P/a/telegram-demo.gif")" -le 1572864 ]'
  ok "post: deterministic (two runs, same bytes)" '(for f in telegram-demo.mp4 telegram-demo.webm telegram-demo.gif telegram-demo-poster.png; do cmp -s "$P/a/$f" "$P/b/$f" || exit 1; done)'
  ok "post: no location/model/creation tags, no audio" 'info "$P/in.mov" | grep -iqE "location" && (for f in "$P"/a/telegram-demo*; do ! info "$f" | grep -iqE "location|iso6709|model|creation_time|Audio:" || exit 1; done)'
  ok "post: --check passes on all four outputs, sheets outside the output dir" '(for f in "$P"/a/telegram-demo*; do FFMPEG="$FF" "$K/post.sh" --check "$f" >/dev/null 2>&1 || exit 1; done) && [ -z "$(ls "$P"/a/*sheet* 2>/dev/null)" ]'
  "$FF" -hide_banner -loglevel error -f lavfi -i testsrc2=s=320x640:r=30:d=1 -c:v libx264 -preset ultrafast \
    -metadata title="Owner Name phone" -metadata comment=owner@example.com -metadata com.samsung.android.utc_offset=+0530 -movflags use_metadata_tags "$P/tagged.mp4"
  ok "post: --check fails on free-form tags (title, comment, com.samsung)" '! FFMPEG="$FF" "$K/post.sh" --check "$P/tagged.mp4" >/dev/null 2>&1'
  "$FF" -hide_banner -loglevel error -f lavfi -i testsrc2=s=320x640:r=30:d=1 -f lavfi -i testsrc2=s=320x640:r=30:d=1 -map 0 -map 1 -c:v libx264 -preset ultrafast -map_metadata -1 -fflags +bitexact "$P/two.mp4"
  "$FF" -hide_banner -loglevel error -f lavfi -i testsrc2=s=320x640:r=30:d=1 -c:v libvpx-vp9 -deadline realtime -map_metadata -1 -fflags +bitexact -flags:v +bitexact -metadata MAJOR_BRAND="Owner Name +91 98" "$P/brand.webm"
  ok "post: --check pins values of allowed keys (MAJOR_BRAND with text)" '! FFMPEG="$FF" "$K/post.sh" --check "$P/brand.webm" >/dev/null 2>&1'
  "$FF" -hide_banner -loglevel error -f lavfi -i testsrc2=s=320x640:r=30:d=1 -c:v libx264 -preset ultrafast -map_metadata -1 -fflags +bitexact -flags:v +bitexact "$P/xmp0.mp4"
  bun -e 'const fs=require("fs");const [i,o]=process.argv.slice(1);const x=Buffer.from("<x:xmpmeta xmlns:x=\"adobe:ns:meta/\"><rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\"><rdf:Description xmlns:dc=\"http://purl.org/dc/elements/1.1/\" dc:creator=\"Owner Name\"/></rdf:RDF></x:xmpmeta>");const u=Buffer.from("BE7ACFCB97A942E89C71999491E3AFAC","hex");const b=Buffer.alloc(8);b.writeUInt32BE(8+16+x.length);b.write("uuid",4);fs.writeFileSync(o,Buffer.concat([fs.readFileSync(i),b,u,x]))' "$P/xmp0.mp4" "$P/xmp.mp4"
  ok "post: --check sees XMP in an MP4" '! FFMPEG="$FF" "$K/post.sh" --check "$P/xmp.mp4" >/dev/null 2>&1'
  ok "post: --check fails on a second stream" '! FFMPEG="$FF" "$K/post.sh" --check "$P/two.mp4" >/dev/null 2>&1'
  px() { "$FF" -hide_banner -loglevel error -i "$1" -vf "crop=8:8:$2:$3,format=gray" -frames:v 1 -f rawvideo - | od -An -v -tu1 | tr -s " \n" "\n" | grep -v "^$"; }
  ok "post: --fill paints its box black (and only its box)" 'FFMPEG="$FF" "$K/post.sh" "$P/in.mov" --out "$P/f" --fill 0,0,1,0.5 --preview 1 >/dev/null 2>&1 && [ -z "$(px "$P/f/preview-1.png" 10 10 | awk "\$1 > 20")" ] && [ -n "$(px "$P/f/preview-1.png" 10 600 | awk "\$1 > 20")" ]'
  o=$(FFMPEG="$FF" "$K/post.sh" "$P/in.mov" --preview 1 2>/dev/null); o=${o%% (*}; od=$(dirname "$o")
  case $od in /var/tmp/telegram-demo-??????) echo "$od" >> "$MINE" ;; esac
  ok "post: default output is a fresh private dir under /var/tmp" '[[ $od == /var/tmp/telegram-demo-?????? ]] && [ -O "$od" ] && [ -n "$(find "$od" -maxdepth 0 -perm 700)" ] && [ -s "$o" ]'
  mkdir -m 777 "$P/ww"; chmod 777 "$P/ww"
  ok "post: world-writable --out refused, nothing written" '! FFMPEG="$FF" "$K/post.sh" "$P/in.mov" --out "$P/ww" --preview 1 >/dev/null 2>&1 && [ -z "$(ls -A "$P/ww")" ]'
  mkdir -m 700 "$P/target"; ln -s "$P/target" "$P/sl"
  ok "post: symlinked --out refused, nothing written" '! FFMPEG="$FF" "$K/post.sh" "$P/in.mov" --out "$P/sl" --preview 1 >/dev/null 2>&1 && [ -z "$(ls -A "$P/target")" ]'
  ok "post: symlinked --out with trailing slashes refused" '! FFMPEG="$FF" "$K/post.sh" "$P/in.mov" --out "$P/sl//" --preview 1 >/dev/null 2>&1 && [ -z "$(ls -A "$P/target")" ]'
  mkdir -m 755 "$P/open"; chmod 755 "$P/open"
  ok "post: existing --out not 0700 refused and left as it was" '! FFMPEG="$FF" "$K/post.sh" "$P/in.mov" --out "$P/open" --preview 1 >/dev/null 2>&1 && [ -n "$(find "$P/open" -maxdepth 0 -perm 755)" ] && [ -z "$(ls -A "$P/open")" ]'
  mkdir -m 700 "$P/other"
  if chown nobody "$P/other" 2>/dev/null && [ ! -O "$P/other" ]; then
    ok "post: --out owned by another user refused" '! FFMPEG="$FF" "$K/post.sh" "$P/in.mov" --out "$P/other" --preview 1 >/dev/null 2>&1 && [ -z "$(ls -A "$P/other")" ]'
    chown "$(id -u)" "$P/other"
  else echo "skip other-owned --out case (needs root)"; fi
  ok "post: no temporary .part files left" '[ -z "$(ls -A "$P"/a/.part-* 2>/dev/null)" ]'
  ok "post: --check flags the raw input" '! FFMPEG="$FF" "$K/post.sh" --check "$P/in.mov" >/dev/null 2>&1'
  cp "$P/in.mov" "$P/a/telegram-demo.mp4"
  ok "post: refuses to overwrite its input" '! FFMPEG="$FF" "$K/post.sh" "$P/a/telegram-demo.mp4" --out "$P/a" >/dev/null 2>&1 && cmp -s "$P/in.mov" "$P/a/telegram-demo.mp4"'
  ok "post: bad rectangle refused" '! FFMPEG="$FF" "$K/post.sh" "$P/in.mov" --out "$P/c" --blur 0.5,0,0.6,0.1 >/dev/null 2>&1'
fi

if [ $fail != 0 ]; then echo "FAILED"; exit 1; fi
if [ $skipped != 0 ]; then echo "PASSED WITH $skipped SKIPPED (post.sh untested: no ffmpeg)"; else echo "all passed"; fi
