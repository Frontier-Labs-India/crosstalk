#!/usr/bin/env bash
# Builds the one-line installer's files in the layout nginx serves: install.sh, dl/claude-cross.tar.gz, dl/claude-cross.tar.gz.sha256,
# dl/version.json ({"version","sha256"}, read by crossctl update and the plugin's update notice). Unsigned: the owner signs
# a dist offline with scripts/release-sign.sh, which adds dl/version.json.sig (docs/RELEASING.md).
# Packs from git HEAD, never the working tree, and refuses if the packaged paths have uncommitted or untracked changes.
# CROSS_DIST_ALLOW_DIRTY=1 (tests only) packs a snapshot of the working tree instead (untracked, not ignored, files included).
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
# swapping the pinned keys is for tests' throwaway keys only, never a real build
[ -z "${CROSS_DIST_RELEASE_KEYS:-}" ] || [ "${CROSS_DIST_ALLOW_DIRTY:-}" = 1 ] || { echo "CROSS_DIST_RELEASE_KEYS is for tests only (with CROSS_DIST_ALLOW_DIRTY=1)" >&2; exit 1; }
if [ -n "$(git status --porcelain -- "${PATHS[@]}" ':(exclude)plugin/test')" ]; then
  if [ "${CROSS_DIST_ALLOW_DIRTY:-}" != 1 ]; then
    echo "uncommitted changes under packaged paths; commit them first:" >&2
    git status --short -- "${PATHS[@]}" ':(exclude)plugin/test' >&2
    exit 1
  fi
  REF=dirty
fi
# The snapshot: the working tree's packaged paths, untracked (not ignored) files included, staged in a throwaway copy of
# the index (the real one is never touched) and committed with HEAD's dates, so the same tree always gives the same
# commit and, through git archive's mtimes, the same tarball bytes.
# CROSS_DIST_RELEASE_KEYS=<file> (tests only) packs that file as plugin/release-keys.json: a throwaway signing key.
if [ "$REF" = dirty ] || [ -n "${CROSS_DIST_RELEASE_KEYS:-}" ]; then
  IDX="$(mktemp)"
  cp "$(git rev-parse --git-path index)" "$IDX"
  GIT_INDEX_FILE="$IDX" git add -A -- "${PATHS[@]}" ':(exclude)plugin/test'
  if [ -n "${CROSS_DIST_RELEASE_KEYS:-}" ]; then
    GIT_INDEX_FILE="$IDX" git update-index --add --cacheinfo "100644,$(git hash-object -w -- "$CROSS_DIST_RELEASE_KEYS"),plugin/release-keys.json"
  fi
  TREE="$(GIT_INDEX_FILE="$IDX" git write-tree)"
  rm -f "$IDX"
  D="$(git log -1 --format=%cd --date=raw HEAD)"
  REF="$(echo snapshot | GIT_AUTHOR_DATE="$D" GIT_COMMITTER_DATE="$D" GIT_AUTHOR_NAME=build GIT_AUTHOR_EMAIL=build@localhost GIT_COMMITTER_NAME=build GIT_COMMITTER_EMAIL=build@localhost git commit-tree "$TREE" -p HEAD)"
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
# A fresh install has no bundle yet to verify with: the installer carries the verifier and the keys (read -d '', not a
# heredoc inside $(...), which macOS's bash 3.2 misparses).
REL="$(mktemp -d)"
git show "$REF:plugin/src/release.ts" > "$REL/ts"
git show "$REF:plugin/release-keys.json" > "$REL/keys"
! grep -qx CROSS_RELEASE_EOF "$REL/ts" "$REL/keys" || { echo "release.ts or release-keys.json contains the heredoc marker" >&2; exit 1; }
{
  echo "IFS= read -r -d '' RELEASE_TS <<'CROSS_RELEASE_EOF' || true"; printf "%s\n" "$(cat "$REL/ts")"; echo CROSS_RELEASE_EOF
  echo "IFS= read -r -d '' RELEASE_KEYS <<'CROSS_RELEASE_EOF' || true"; printf "%s\n" "$(cat "$REL/keys")"; echo CROSS_RELEASE_EOF
  echo "RELEASE_VERSION=$VERSION"
} > "$REL/block"
awk -v f="$REL/block" '$0 == "RELEASE_TS=\"\" RELEASE_KEYS=\"\" RELEASE_VERSION=\"\"" { while ((getline l < f) > 0) print l; n++; next } { print } END { exit n != 1 }' \
  "$OUT/install.sh" > "$REL/install.sh" || { echo "install.sh has no release verifier line to fill" >&2; exit 1; }
cat "$REL/install.sh" > "$OUT/install.sh"
rm -rf "$REL"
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
