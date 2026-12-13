#!/usr/bin/env bash
# Sends the fresh encrypted hub backup (hub-YYYY-MM-DD.db.gz.age, written by backup.sh) to the owner's Telegram private
# chat with the hub bot. Run by claude-cross-backup-upload.service right after claude-cross-backup.service, as a
# throwaway DynamicUser that can read the .age file (group claude-cross) but neither hub.db nor the plaintext backups.
# With --backup-failed (claude-cross-backup-alert.service, OnFailure= of the backup unit) it only tells the owner that
# the local backup failed: the upload unit does not run then.
# TG_BOT_TOKEN and TG_OWNER_ID come from the hub's EnvironmentFile. The token reaches curl only in a config on stdin:
# never in argv, never in output; Telegram's error text is scrubbed before it is printed. See docs/BACKUP.md.
set -uo pipefail
DIR="${BACKUP_DIR:-/var/backups/claude-cross}"
API="${TG_API:-https://api.telegram.org}"
MAX="${BACKUP_TG_MAX_BYTES:-50000000}"  # Telegram bots may send files up to 50 MB
TRIES="${BACKUP_TG_TRIES:-4}" DELAY="${BACKUP_TG_DELAY:-30}"
PUB="${BACKUP_PUB:-/etc/claude-cross/backup.pub}"  # the unit mounts it in, only to tell "no key" from "backup missing"

# Not exported: age, curl and anything else this runs never inherit the token.
tok="${TG_BOT_TOKEN:-}" owner="${TG_OWNER_ID:-}"
unset TG_BOT_TOKEN TG_OWNER_ID
[ -n "$tok" ] && [ -n "$owner" ] || { echo "backup-upload: no Telegram configured (TG_BOT_TOKEN, TG_OWNER_ID); nothing sent"; exit 0; }
# Both go into a curl config line: anything but the documented shapes could inject options.
[[ "$owner" =~ ^-?[0-9]+$ ]] || { echo "backup-upload: TG_OWNER_ID is not numeric; nothing sent" >&2; exit 1; }
[[ "$tok" =~ ^[0-9]+:[A-Za-z0-9_-]+$ ]] || { echo "backup-upload: TG_BOT_TOKEN is malformed; nothing sent" >&2; exit 1; }

# Telegram's description only, token and anything token-shaped removed, printable, short.
scrub() {
  local s="${1//"$tok"/[redacted]}"
  [[ "$s" =~ \"description\":\"([^\"]*)\" ]] && s="${BASH_REMATCH[1]}"
  s="$(printf '%s' "$s" | tr -cd '[:print:]' | sed -E 's/[0-9]{5,}:[A-Za-z0-9_-]{20,}/[redacted]/g')"
  printf '%s' "${s:0:200}"
}
# curl config value: backslash and double quote escaped, newlines as \n.
q() { local s="${1//\\/\\\\}"; s="${s//\"/\\\"}"; printf '%s' "${s//$'\n'/\\n}"; }
# $1 method, then config lines (form fields). Prints the scrubbed failure and returns non-zero unless Telegram said ok.
tg() {
  local method="$1" out; shift
  out="$( { printf 'url = "%s/bot%s/%s"\nsilent\nshow-error\nmax-time = 300\n' "$(q "$API")" "$tok" "$method"
            printf '%s\n' "$@"; } | curl -K - 2>&1)"
  [[ "$out" == *'"ok":true'* ]] && return 0
  echo "backup-upload: telegram $method failed: $(scrub "$out")" >&2
  return 1
}
alert() { tg sendMessage "form-string = \"chat_id=$owner\"" "form-string = \"text=$(q "$1")\""; }

if [ "${1:-}" = --backup-failed ]; then
  alert "🔴 crosstalk hub local backup failed on $(date +%F); nothing was sent off-site. See: journalctl -u claude-cross-backup" \
    && { echo "backup-upload: told the owner the local backup failed"; exit 0; }
  exit 1
fi
# No age or no key: backup.sh made a plain copy only, by the owner's choice; stay quiet as it does.
command -v age >/dev/null || { echo "backup-upload: age is not installed; nothing to send"; exit 0; }
[ -e "$PUB" ] || { echo "backup-upload: no recipient key at $PUB; nothing to send"; exit 0; }
# The newest encrypted file from the last 12 hours (the backup unit ran just before; the date may have rolled over).
ENC="$(find "$DIR" -maxdepth 1 -type f -name 'hub-????-??-??.db.gz.age' -mmin -720 -printf '%T@ %p\n' 2>/dev/null | sort -rn | head -n 1)"
ENC="${ENC#* }"
if [ -z "$ENC" ]; then
  echo "backup-upload: age and the key are set up but there is no fresh encrypted backup in $DIR; telling the owner" >&2
  alert "🔴 crosstalk hub: no fresh encrypted backup in $DIR on $(date +%F); nothing was sent off-site. See: journalctl -u claude-cross-backup"
  exit 1
fi
DAY="${ENC##*/hub-}"; DAY="${DAY%.db.gz.age}"

size="$(stat -c %s "$ENC")"
human="$(numfmt --to=iec --suffix=B "$size" 2>/dev/null || echo "$size bytes")"
if [ "$size" -gt "$MAX" ]; then
  echo "backup-upload: $ENC is $human, over Telegram's limit; sending an alert only, the local copy stays" >&2
  alert "⚠️ crosstalk hub backup $DAY too large for Telegram ($human). The encrypted copy stays on the server: $ENC"
  exit 1
fi

sum="$(sha256sum "$ENC")"; sum="${sum%% *}"
name="${ENC##*/}"
caption="crosstalk hub backup $DAY
size $human
sha256 $sum
restore: age -d -i backup.key $name | gunzip > hub.db"
for ((i = 1; i <= TRIES; i++)); do
  if tg sendDocument "form-string = \"chat_id=$owner\"" "form-string = \"caption=$(q "$caption")\"" "form = \"document=@$(q "$ENC")\""; then
    echo "backup-upload: sent $name ($human, sha256 $sum)"
    exit 0
  fi
  [ "$i" -lt "$TRIES" ] && sleep $((DELAY * i))
done
echo "backup-upload: giving up after $TRIES attempts; the local copy stays at $ENC" >&2
alert "🔴 crosstalk hub backup $DAY could not be sent after $TRIES attempts. The encrypted copy stays on the server: $ENC" || true
exit 1
