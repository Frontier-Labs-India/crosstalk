#!/usr/bin/env bash
# Version matrix on the dev box (design A.3), run by deploy/claude-cross-compat.{timer,service} and
# deploy/claude-cross-compat-notify.service. See docs/compat/README.md for the install steps.
#
#   compat-run.sh should-run   ExecCondition: exit 0 to run (claude's version differs from the last one tested, a week
#                              has passed, nothing was tested yet, or claude is missing so run fails loudly), 1 to skip
#   compat-run.sh run          scripts/e2e.sh against the live CLI; records $STATE/last, last-run.json, tested-with.json
#                              (the shape of plugin/tested-with.json, testedLatest moving only on a pass) and writes
#                              $STATE/notify (fields only, no text) only on a failure, an unfinished run or when a
#                              version first passes. Exit 1 on failure.
#   compat-run.sh notify       sends $STATE/notify to the owner through the hub bot (TG_BOT_TOKEN/TG_OWNER_ID from the
#                              unit's EnvironmentFile); the token goes to curl as a config on stdin, never in argv
#
# run never holds the bot token: it runs as the compat login user without the hub's EnvironmentFile, and drops TG_* from
# e2e's environment anyway (e2e starts live claude sessions that have Bash).
set -euo pipefail
REPO="${COMPAT_REPO:-$(builtin cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." >/dev/null && pwd)}"
STATE="${COMPAT_STATE:-${STATE_DIRECTORY:-/var/lib/claude-cross-compat}}"
E2E="${COMPAT_E2E:-$REPO/scripts/e2e.sh}"
WEEK=$((7 * 24 * 3600))

version() { claude --version 2>/dev/null | sed -n '1s/^ *\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\).*/\1/p' || true; }
json_get() { sed -n "s/.*\"$1\": *\"\([^\"]*\)\".*/\1/p" "$2" 2>/dev/null | head -1 || true; }

# $STATE/notify holds only "kind version passed failed-steps prev", never message text: the e2e sessions run as this
# user and could rewrite it, so the notifier validates each field and words the message from fixed templates.
record() { printf '%s %s %s %s %s\n' "$@" > "$STATE/notify.tmp"; chmod 644 "$STATE/notify.tmp"; mv "$STATE/notify.tmp" "$STATE/notify"; }

message() {
  local kind version passed failed prev extra V='^[0-9]+\.[0-9]+\.[0-9]+$'
  read -r kind version passed failed prev extra < "$STATE/notify" || true
  local bad="crosstalk compat: the run's result file is malformed; see journalctl -u claude-cross-compat"
  [ -z "${extra:-}" ] && [[ "${passed:-}" =~ ^([0-9]+/[0-9]+|-)$ ]] && [[ "${failed:-}" =~ ^([0-9]{1,2}(,[0-9]{1,2}){0,9}|-)$ ]] \
    && [[ "${prev:-}" =~ $V|^(none|-)$ ]] || { echo "$bad"; return; }
  [ "$kind" = noclaude ] && { echo "crosstalk compat: claude is missing or prints no version; nothing was tested"; return; }
  [[ "${version:-}" =~ $V ]] || { echo "$bad"; return; }
  case "$kind" in
    pass) echo "crosstalk compat: tested with Claude Code $version (e2e $passed passed)" ;;
    fail) echo "crosstalk compat: Claude Code $version FAILED the e2e run ($passed passed; failing steps: ${failed//,/, }; latest tested: $prev). Log: $STATE/e2e.log" ;;
    unfinished) echo "crosstalk compat: the run for Claude Code $version did not finish (killed or timed out); see journalctl -u claude-cross-compat" ;;
    *) echo "$bad" ;;
  esac
}

should_run() {
  local v last lv lt
  v="$(version)"
  [ -n "$v" ] || return 0
  [ -f "$STATE/last" ] || return 0
  read -r lv lt < "$STATE/last" || true
  [[ "${lt:-}" =~ ^[0-9]+$ ]] || return 0
  if [ "$v" != "$lv" ] || [ $(( $(date +%s) - lt )) -ge $WEEK ]; then return 0; fi
  rm -f "$STATE/notify" # a skipped run must not re-send the previous run's message
  return 1
}

run() {
  local v now day min prev result=fail passed="" failed log="$STATE/e2e.log"
  mkdir -p "$STATE"
  rm -f "$STATE/notify"
  v="$(version)" now="$(date +%s)" day="$(date -u +%F)"
  min="$(json_get min "$REPO/plugin/tested-with.json")"
  prev="$(json_get testedLatest "$STATE/tested-with.json")"
  [ -n "$min" ] || { echo "compat: no claudeCode.min in $REPO/plugin/tested-with.json" >&2; return 1; }
  if [ -z "$v" ]; then
    record noclaude - - - -
    echo "compat: no claude version" >&2
    return 1
  fi
  # Until e2e finishes, a killed run (TimeoutStartSec, OOM) still leaves the notifier something to say, and its version
  # in last, so a hanging version is retried weekly rather than silently every day.
  printf '%s %s\n' "$v" "$now" > "$STATE/last"
  chmod 644 "$STATE/last"
  record unfinished "$v" - - "${prev:-none}"
  ( umask 077; : > "$log" )
  if env -u TG_BOT_TOKEN -u TG_OWNER_ID -u TG_FAKE bash "$E2E" > "$log" 2>&1; then result=pass; fi
  passed="$(sed -n 's/^e2e: \([0-9]*\/[0-9]*\) passed$/\1/p' "$log" | tail -1)"
  failed="$(sed -n 's/^e2e: FAIL \([0-9]\{1,2\}\) .*/\1/p' "$log" | head -10 | paste -sd, - || true)"
  printf '%s %s\n' "$v" "$now" > "$STATE/last"
  printf '{"version":"%s","result":"%s","passed":"%s","date":"%s"}\n' "$v" "$result" "${passed:-?}" "$day" > "$STATE/last-run.json"
  if [ "$result" = pass ]; then
    printf '{"claudeCode":{"min":"%s","testedLatest":"%s","testedOn":"%s"}}\n' "$min" "$v" "$day" > "$STATE/tested-with.json"
    if [ "$v" = "$prev" ]; then rm -f "$STATE/notify"; else record pass "$v" "${passed:--}" - "${prev:-none}"; fi
  else
    record fail "$v" "${passed:--}" "${failed:--}" "${prev:-none}"
  fi
  chmod 644 "$STATE/last" "$STATE/last-run.json" "$STATE/tested-with.json" 2>/dev/null || true
  echo "compat: Claude Code $v $result (${passed:-?})"
  [ "$result" = pass ]
}

notify() {
  [ -s "$STATE/notify" ] || { echo "compat: nothing to send"; return 0; }
  # Never echo the token: validate it silently, and hand it to curl only through its config on stdin.
  [[ "${TG_BOT_TOKEN:-}" =~ ^[0-9]+:[A-Za-z0-9_-]+$ ]] || { echo "compat: TG_BOT_TOKEN missing or malformed in the EnvironmentFile" >&2; return 1; }
  [[ "${TG_OWNER_ID:-}" =~ ^-?[0-9]+$ ]] || { echo "compat: TG_OWNER_ID missing or not numeric in the EnvironmentFile" >&2; return 1; }
  printf 'url = "https://api.telegram.org/bot%s/sendMessage"\n' "$TG_BOT_TOKEN" \
    | curl -sS --fail --proto =https --max-time 30 -o /dev/null -K - \
        --data-urlencode "chat_id=$TG_OWNER_ID" --data-urlencode "text=$(message)" \
    || { echo "compat: telegram send failed" >&2; return 1; }
  echo "compat: owner notified"
}

case "${1:-}" in
  should-run) should_run ;;
  run) run ;;
  notify) notify ;;
  *) echo "usage: $0 should-run|run|notify" >&2; exit 2 ;;
esac
