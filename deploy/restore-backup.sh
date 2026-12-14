#!/usr/bin/env bash
# Decrypts an encrypted hub backup and checks it:
#   deploy/restore-backup.sh [--install] <hub-YYYY-MM-DD.db.gz.age> <identity-file> [target-dir]
# Without --install it writes <target-dir>/hub-YYYY-MM-DD.db (default: the current directory), never the live hub.db,
# and refuses a target-dir that holds the live hub.db. With --install (as root, hub stopped) it replaces the live
# hub.db with the checked copy, owned by claude-cross, mode 0600. Full drill: docs/BACKUP.md.
# The identity file is only handed to age: this script never prints it.
set -euo pipefail
LIVE="${RESTORE_LIVE_DB:-/var/lib/claude-cross/hub.db}"
OWNER="${RESTORE_OWNER:-claude-cross}"
UNIT="${RESTORE_UNIT:-claude-cross-hub}"
die() { echo "restore: $*" >&2; exit 1; }
usage() { echo "usage: $0 [--install] <file.db.gz.age> <identity-file> [target-dir]" >&2; exit 2; }

install=0
[ "${1:-}" = --install ] && { install=1; shift; }
[ $# -ge 2 ] && [ $# -le 3 ] || usage
src="$1" id="$2" dir="${3:-.}"
[ -f "$src" ] || die "no such file: $src"
[ -f "$id" ] || die "no such identity file: $id"
[ -d "$dir" ] || die "no such directory: $dir"
command -v age >/dev/null || die "age is not installed"
command -v sqlite3 >/dev/null || die "sqlite3 is not installed"
livedir="$(dirname -- "$LIVE")"
if [ "$install" = 0 ] && [ -d "$livedir" ] && [ "$(realpath -- "$dir")" = "$(realpath -- "$livedir")" ]; then
  die "$dir holds the live hub.db: restore elsewhere, or use --install with the hub stopped"
fi

name="$(basename -- "$src")"; name="${name%.age}"; name="${name%.gz}"
case "$name" in *.db) ;; *) name="$name.db" ;; esac
out="$dir/$name"
# --install runs as root and chowns the staged file: nobody else may be able to rename or replace anything in the
# staging path, so target-dir must be ours and writable by nobody else (/root is; the live dir is not).
if [ "$install" = 1 ] && { [ "$(stat -c %u -- "$dir")" != "$(id -u)" ] || [ -n "$(find "$dir" -maxdepth 0 -perm /022)" ]; }; then
  die "target-dir $dir must be owned by you and writable by nobody else for --install (e.g. /root)"
fi
umask 077
stage="$(mktemp -d "$dir/.restore-XXXXXX")"  # 0700, ours
trap 'rm -rf -- "$stage"' EXIT
tmp="$stage/hub.db"
. "$(dirname -- "${BASH_SOURCE[0]}")/age-recipients.sh"
info=$(age_check_decrypt "$(command -v age)" "$src" "$id") || die "post-quantum backup or identity: install age >= $AGE_PQ_MIN (docs/BACKUP.md)"
echo "restore: $src $info"
age -d -i "$id" -- "$src" | gunzip > "$tmp" || die "decrypting $src failed (wrong identity file, or a damaged file)"
res="$(sqlite3 "$tmp" 'PRAGMA integrity_check;' 2>&1)" || true
[ "$res" = ok ] || die "integrity check failed, nothing restored: ${res:0:300}"

if [ "$install" = 0 ]; then
  mv -fT -- "$tmp" "$out"  # -T: a planted symlink at $out is replaced, never followed into a directory
  echo "restore: integrity ok; wrote $out"
  echo "restore: to put it live: systemctl stop $UNIT; $0 --install $src <identity-file>; systemctl start $UNIT"
  exit 0
fi

# Stopped means inactive or failed with nothing queued: a hub in its Restart=always loop is "activating" and would
# reopen hub.db between the renames below. It stays stopped until you start it.
state="$(systemctl show -p ActiveState --value "$UNIT")"
case "$state" in inactive|failed) ;; *) die "$UNIT is not stopped ($state): systemctl stop $UNIT first" ;; esac
[ -z "$(systemctl show -p Job --value "$UNIT")" ] || die "$UNIT has a pending job: wait for it, then systemctl stop $UNIT"
install -d "$livedir"
# The live directory belongs to the hub's user: as root, never open or copy onto a path it could have planted. Only
# renames and unlinks there (they act on the link itself); the new file is prepared in a 0700 dir of our own first.
# The old database keeps its WAL and SHM under matching names (SQLite pairs <db>-wal with <db>): after a crash the WAL
# holds committed data. A fresh name per run, so a second restore never overwrites the first one's rollback copy.
old="$LIVE.before-restore-$(date +%Y%m%dT%H%M%S.%N)"
for p in "$LIVE" "$LIVE-wal" "$LIVE-shm"; do
  [ ! -L "$p" ] || die "$p is a symlink: refusing (inspect it, remove it, retry)"
done
for p in "$old" "$old-wal" "$old-shm"; do
  [ ! -e "$p" ] && [ ! -L "$p" ] || die "$p already exists: refusing"
done
chown -h "$OWNER:$OWNER" "$tmp"; chmod 0600 "$tmp"
[ ! -L "$tmp" ] && [ "$(stat -c %U -- "$tmp")" = "$OWNER" ] || die "staged file $tmp changed under us: refusing"
for x in "" -wal -shm; do
  if [ -e "$LIVE$x" ]; then mv -fT -- "$LIVE$x" "$old$x"; fi
done
[ -e "$old" ] && echo "restore: kept the previous hub.db (with its WAL/SHM, if any) as $old"
mv -fT -- "$tmp" "$LIVE" || die "install failed after the old db was moved aside; rollback copy is $old (restore it by moving it back to $LIVE)"
echo "restore: integrity ok; installed $LIVE ($OWNER, 0600). The hub stays stopped: systemctl start $UNIT; crossctl-admin peers"
