#!/usr/bin/env bash
# Hub-down alerts, run every 2 minutes by claude-cross-health.timer. Checks the public health URL (so a hub crash, nginx
# and TLS problems all count) and the certificate's expiry. Tells the owner on Telegram only on a state change (down
# after 2 failed checks in a row, then up again) and, at most once a day, when the certificate expires in under 14 days.
# A state change is recorded only once Telegram accepted the alert, so a failed send is retried on the next run.
# Not detected: the whole VPS being down (that needs a checker elsewhere).
# TG_BOT_TOKEN and TG_OWNER_ID come from the hub's EnvironmentFile. The token reaches curl only in a config on stdin:
# never in argv (ps shows it), never in output or logs.
set -uo pipefail
URL="${HEALTH_URL:-https://hub.authcha.cloud/v1/health}"
HOST="${CERT_HOST:-hub.authcha.cloud}" PORT="${CERT_PORT:-443}"
API="${TG_API:-https://api.telegram.org}"
DIR="${STATE_DIRECTORY:-/var/lib/claude-cross-health}"
# Alerts go to Telegram only: a hub without a bot (Telegram is optional) has nobody to tell, so there is nothing to do.
[ -n "${TG_BOT_TOKEN:-}" ] && [ -n "${TG_OWNER_ID:-}" ] || { echo "health-check: no Telegram configured (TG_BOT_TOKEN, TG_OWNER_ID); no alerts"; exit 0; }
mkdir -p "$DIR"

# Succeeds only if Telegram accepted the message. curl's own errors are dropped: they could name the URL.
send() {
  curl -fs --max-time 15 -o /dev/null -K - --data-urlencode "chat_id=$TG_OWNER_ID" --data-urlencode "text=$1" 2>/dev/null <<EOF
url = "$API/bot$TG_BOT_TOKEN/sendMessage"
EOF
  local rc=$?
  [ $rc = 0 ] || echo "health-check: telegram send failed (curl exit $rc)" >&2
  return $rc
}

state="$(cat "$DIR/state" 2>/dev/null || echo up)"
fails="$(cat "$DIR/fails" 2>/dev/null)"
case "$fails" in ''|*[!0-9]*) fails=0 ;; esac  # a garbled file must never wedge the alerts
if out="$(curl -fsS --max-time 10 "$URL" 2>&1)" && [ "$out" = '{"ok":true}' ]; then
  echo 0 > "$DIR/fails"
  if [ "$state" = down ]; then send "✅ crosstalk hub is back up." && echo up > "$DIR/state"; fi
else
  fails=$((fails + 1))
  echo "$fails" > "$DIR/fails"
  echo "health-check: check $fails failed: ${out:0:200}" >&2
  if [ "$fails" -ge 2 ] && [ "$state" != down ]; then
    send "🔴 crosstalk hub is down ($fails checks in a row failed): ${out:0:200}
Check: systemctl status claude-cross-hub nginx" && echo down > "$DIR/state"
  fi
fi

# Certificate expiry; skipped when the TLS fetch itself fails (the health check covers that).
end="$(timeout 10 openssl s_client -connect "$HOST:$PORT" -servername "$HOST" </dev/null 2>/dev/null | openssl x509 -noout -enddate 2>/dev/null)"
end="${end#notAfter=}"
if [ -n "$end" ] && expires="$(date -d "$end" +%s 2>/dev/null)"; then
  left=$(( (expires - $(date +%s)) / 86400 )) today="$(date +%F)"
  if [ "$left" -lt 14 ] && [ "$(cat "$DIR/cert_day" 2>/dev/null)" != "$today" ]; then
    send "⚠️ TLS certificate for $HOST expires in $left days ($end).
Check renewal: systemctl list-timers 'certbot*'" && echo "$today" > "$DIR/cert_day"
  fi
fi
exit 0
