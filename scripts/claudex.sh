# Source from ~/.bashrc or ~/.zshrc. Defines claudex and crossctl.
# Never combine claudex with --dangerously-skip-permissions or bypassPermissions mode.
# builtin cd with output discarded: CDPATH echoes and zsh chpwd hooks must not leak into the value.
CROSS_REPO="${CROSS_REPO:-$(builtin cd -- "$(dirname -- "${BASH_SOURCE[0]:-${(%):-%x}}")/.." >/dev/null && pwd)}"
# Pre-approved: the crosstalk tools except publish_note/supersede_note (R27: publishing always prompts), and reads inside the project only (R20). A peer message must not be able to make the
# session read secrets elsewhere and send them out without a prompt, so secret paths are also denied outright.
# report_outcome is pre-allowed too: its detail is capped at 500 characters, secret-scanned on both sides and shown only to
# the owner; it cannot set a default (R30: only the owner promotes); one outcome per peer per record, 30 per hour; records
# it lifts to recommended stay hidden from get_standards unless asked for; a prompt per outcome would only breed fatigue.
# stage_notes is pre-allowed: a staged batch is invisible to everyone and publishes nothing; publish_notes (never
# pre-allowed, R27) commits it only after the user approves the listing the hub renders from that very batch.
CROSS_ALLOWED="mcp__plugin_crosstalk_crosstalk__peers,mcp__plugin_crosstalk_crosstalk__inbox,mcp__plugin_crosstalk_crosstalk__send,mcp__plugin_crosstalk_crosstalk__reply,mcp__plugin_crosstalk_crosstalk__search_notes,mcp__plugin_crosstalk_crosstalk__get_note,mcp__plugin_crosstalk_crosstalk__get_standards,mcp__plugin_crosstalk_crosstalk__get_slots,mcp__plugin_crosstalk_crosstalk__report_outcome,mcp__plugin_crosstalk_crosstalk__stage_notes,Read(./**),Grep(./**)"
CROSS_DENIED=""
for _cross_t in Read Grep; do  # Glob is checked against Read rules (Claude Code warns that Glob(path) rules never match)
  for _cross_p in '~/.ssh/**' '~/.claude/channels/**' '~/.aws/**' '~/.config/**' '**/.env' '**/.env.*' '**/.npmrc' '**/.git/config' '**/*credentials*' '**/id_*' '**/*.pem' '**/*.key' '**/*.p12'; do
    CROSS_DENIED="$CROSS_DENIED${CROSS_DENIED:+,}$_cross_t($_cross_p)"
  done
done
unset _cross_t _cross_p
# Auto-update (R22c, at most once a day: crossctl update --auto) before launch unless CROSS_AUTO_UPDATE=0 or this file is sourced from a checkout rather than the
# installed bundle; a failed or offline update prints one line and launch goes on. It runs from $HOME: Bun auto-loads
# ./bunfig.toml (preload) and ./.env from its cwd, and this runs before Claude Code's trust prompt for the project.
claudex() {
  if [ "${CROSS_AUTO_UPDATE:-1}" != 0 ] && [ "$CROSS_REPO" -ef "$HOME/.local/share/claude-cross" ]; then ( builtin cd "$HOME" && crossctl update --auto ) || true; fi
  # Local mode (crossctl local): start the local hub if it is not running and join this project to it (also from $HOME).
  # Exit 3: this project uses local mode and the local hub is unavailable (e.g. its port held by another user's program):
  # stop here, visibly, rather than start an unconnected session. Any other failure is reported and the launch goes on.
  if [ -f "$HOME/.local/share/claude-cross/local/local.json" ]; then
    local _rc=0
    ( _d="$PWD"; builtin cd "$HOME" && CROSS_PROJECT_DIR="$_d" crossctl local --quiet ) || _rc=$?
    if [ "$_rc" = 3 ]; then
      printf 'crosstalk: the local hub is not available (see the line above), so claude was not started; fix that, or run plain claude without crosstalk\n' >&2
      return 1
    elif [ "$_rc" != 0 ]; then
      printf 'crosstalk: local mode check failed (see the line above); starting anyway\n' >&2
    fi
  fi
  # Version guard (crossctl doctor --guard, run with bun directly so it is never a shadowing function): one line when claude is newer than tested; refuses (exit 3) only when older than the minimum. CROSS_SKIP_VERSION_CHECK=1 skips it.
  if [ "${CROSS_SKIP_VERSION_CHECK:-0}" != 1 ] && [ -f "$CROSS_REPO/plugin/bin/crossctl.ts" ]; then ( builtin cd "$HOME" && bun --no-env-file "$CROSS_REPO/plugin/bin/crossctl.ts" doctor --guard ) || { [ $? != 3 ] || return 1; }; fi
  CROSS_PROJECT_DIR="$PWD" CROSS_PLUGIN_ID=crosstalk@crosstalk claude --permission-mode default --dangerously-load-development-channels plugin:crosstalk@crosstalk --allowedTools "$CROSS_ALLOWED" --disallowedTools "$CROSS_DENIED" "$@"
}
# CROSS_PLUGIN_ID: the id loaded as the channel above. After the rename, the plugin stays inert in sessions started by a
# claudex loaded before it (no CROSS_PLUGIN_ID): their channel flag names the old id, so messages would be acked unseen.
# --no-env-file: a project's .env is never loaded into crossctl (nor passed on to the installer it runs).
crossctl() { bun --no-env-file "$CROSS_REPO/plugin/bin/crossctl.ts" "$@"; }
