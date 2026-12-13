#!/usr/bin/env bash
# Builds the one-line installer's files in the layout nginx serves: install.sh, dl/claude-cross.tar.gz, dl/claude-cross.tar.gz.sha256,
# dl/version.json ({"version","sha256"}, read by crossctl update and the plugin's update notice).
# Packs from git HEAD, never the working tree, and refuses if the packaged paths have uncommitted or untracked changes.
# CROSS_DIST_ALLOW_DIRTY=1 (tests only) packs a snapshot of the working tree's tracked files instead.
# --base URL (a release build, e.g. https://github.com/<org>/<repo>/releases/latest/download) makes the top-level install.sh
# default to that origin; without it install.sh keeps its own default (the hub). The tarball and version.json do not
# depend on it, so one tarball sha serves both. Release assets are flat: upload install.sh and the files under dl/.
# --hub URL (https://host[:port]) makes install.sh enrol with that hub by default (a self-hosted hub: deploy/install-hub.sh <domain>).
# --hub none builds an installer with no default hub (the public page): local mode works, an invite code needs CROSS_HUB_URL.
set -euo pipefail
BASE="" HUBURL=""
while [ "${1:-}" = --base ] || [ "${1:-}" = --hub ]; do
  [ $# -ge 2 ] || { echo "$1 needs a URL" >&2; exit 1; }
  if [ "$1" = --base ]; then BASE="${2%/}"; else HUBURL="${2%/}"; fi
  shift 2
done
if [ -n "$HUBURL" ] && [ "$HUBURL" != none ] && ! [[ "$HUBURL" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?$ ]]; then echo "--hub must be https://host[:port]: $HUBURL" >&2; exit 1; fi
if [ -n "$BASE" ] && { ! [[ "$BASE" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?(/[A-Za-z0-9._~-]+)*$ ]] || [[ "$BASE/" =~ /\.+/ ]]; }; then
  echo "--base must be https://host[/path] (plain path segments): $BASE" >&2; exit 1
fi
ROOT="$(builtin cd -- "$(dirname -- "$0")/.." >/dev/null && pwd)"
OUT="$(mkdir -p "${1:-$ROOT/dist}" && builtin cd -- "${1:-$ROOT/dist}" >/dev/null && pwd)"
cd "$ROOT"
# hub/src and protocol: local mode (crossctl local) runs the same hub on 127.0.0.1; it needs only Bun built-ins.
PATHS=(LICENSE NOTICE .claude-plugin/marketplace.json plugin scripts/claudex.sh scripts/install.sh hub/src protocol/frames.ts protocol/secrets.ts)
REF=HEAD
if [ -n "$(git status --porcelain -- "${PATHS[@]}" ':(exclude)plugin/test')" ]; then
  if [ "${CROSS_DIST_ALLOW_DIRTY:-}" != 1 ]; then
    echo "uncommitted changes under packaged paths; commit them first:" >&2
    git status --short -- "${PATHS[@]}" ':(exclude)plugin/test' >&2
    exit 1
  fi
  REF="$(git stash create)"
  REF="${REF:-HEAD}"
fi
for f in frames secrets; do
  [ "$(git show "$REF:protocol/$f.ts")" = "$(git show "$REF:plugin/src/protocol/$f.ts")" ] \
    || { echo "plugin protocol copy is stale: run scripts/sync-protocol.sh" >&2; exit 1; }
done
mkdir -p "$OUT/dl"
git archive --format=tar "$REF" -- "${PATHS[@]}" ':(exclude)plugin/test' \
  | gzip -n > "$OUT/dl/claude-cross.tar.gz"
(cd "$OUT/dl" && sha256sum claude-cross.tar.gz > claude-cross.tar.gz.sha256)
VERSION="$(git show "$REF:plugin/.claude-plugin/plugin.json" | sed -n 's/^ *"version": *"\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\)".*/\1/p')"
[ -n "$VERSION" ] || { echo "no x.y.z version in plugin/.claude-plugin/plugin.json" >&2; exit 1; }
printf '{"version":"%s","sha256":"%s"}\n' "$VERSION" "$(cut -d' ' -f1 "$OUT/dl/claude-cross.tar.gz.sha256")" > "$OUT/dl/version.json"
git show "$REF:scripts/install.sh" > "$OUT/install.sh"
if [ -n "$BASE" ]; then
  sed -i.bak "s|^BASE=\"\${CROSS_BASE:-https://hub.authcha.cloud}\"|BASE=\"\${CROSS_BASE:-$BASE}\"|" "$OUT/install.sh" && rm -f "$OUT/install.sh.bak"
  grep -qF "BASE=\"\${CROSS_BASE:-$BASE}\"" "$OUT/install.sh" || { echo "install.sh has no default origin line to rewrite" >&2; exit 1; }
fi
if [ -n "$HUBURL" ]; then
  DEF="$HUBURL"; [ "$HUBURL" != none ] || DEF=""
  sed -i.bak "s|^HUB=\"\${CROSS_HUB_URL:-https://hub.authcha.cloud}\"|HUB=\"\${CROSS_HUB_URL:-$DEF}\"|" "$OUT/install.sh" && rm -f "$OUT/install.sh.bak"
  grep -qF "HUB=\"\${CROSS_HUB_URL:-$DEF}\"" "$OUT/install.sh" || { echo "install.sh has no default hub line to rewrite" >&2; exit 1; }
fi
echo "built $OUT from $(git rev-parse --short "$REF")"
