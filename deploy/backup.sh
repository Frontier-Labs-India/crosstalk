#!/usr/bin/env bash
# Daily SQLite online backup, run as the hub's user claude-cross by claude-cross-backup.service; keeps 14 days.
# Needs the sqlite3 CLI. Then, if age and the owner's public key are there, writes an encrypted copy
# hub-YYYY-MM-DD.db.gz.age (gzip, then age to the recipients in backup.pub) for claude-cross-backup-upload.service to
# send to the owner on Telegram. Encrypting needs only the public key, so this user never sees the bot token, and the
# uploader (another user) never sees the plaintext. See docs/BACKUP.md.
set -euo pipefail
umask 077  # the plaintext .db: this user only
DIR="${BACKUP_DIR:-/var/backups/claude-cross}"
DB="${BACKUP_DB:-/var/lib/claude-cross/hub.db}"
# The unit mounts just this file into an otherwise empty /etc/claude-cross (root-only on the host).
PUB="${BACKUP_PUB:-/etc/claude-cross/backup.pub}"
DAY="${BACKUP_DATE:-$(date +%F)}"
OUT="$DIR/hub-$DAY.db"

sqlite3 "$DB" ".backup $OUT"
chmod 0600 "$OUT"
# Older copies made before this umask were 0644: the uploader's group must not read plaintext. Own regular files only.
find "$DIR" -maxdepth 1 -name 'hub-*.db' -type f -user "$(id -u)" -perm /077 -exec chmod 0600 {} +
# Dated files only: hand-made hub-pre-*.db snapshots in the same directory are kept.
find "$DIR" -maxdepth 1 \( -name 'hub-????-??-??.db' -o -name 'hub-????-??-??.db.gz.age' \) -mtime +13 -delete  # +13: nothing older than 14 days
echo "backup: wrote $OUT"

if ! command -v age >/dev/null; then echo "backup: age is not installed; no encrypted copy, nothing will be sent"; exit 0; fi
if [ ! -e "$PUB" ]; then echo "backup: no recipient key at $PUB; no encrypted copy, nothing will be sent"; exit 0; fi
# Present but unusable: plain copy kept; the uploader then sees no fresh file and tells the owner.
if [ ! -r "$PUB" ] || [ ! -s "$PUB" ]; then echo "backup: recipient key $PUB is empty or unreadable (it must be mode 0644); no encrypted copy"; exit 0; fi
# Any recipient age accepts (X25519 today, a post-quantum age1pq1... later); refuse mixed kinds, or post-quantum with
# an age too old for it, before writing anything, and never call it post-quantum unless it is (docs/BACKUP.md).
. "$(dirname -- "${BASH_SOURCE[0]}")/age-recipients.sh"
if ! kind=$(age_describe "$(command -v age)" "$PUB"); then echo "backup: $kind; no encrypted copy"; exit 0; fi
echo "backup: encryption: $kind"
ENC="$OUT.gz.age"
rm -f "$ENC.tmp"
gzip -c "$OUT" | age -R "$PUB" -o "$ENC.tmp"
chmod 0640 "$ENC.tmp"  # group claude-cross: the uploader reads it through SupplementaryGroups
mv -f "$ENC.tmp" "$ENC"
echo "backup: wrote $ENC"
