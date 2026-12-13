#!/usr/bin/env bash
# The owner's release step, run locally (never in CI): scripts/release-publish.sh <tag> <commit-sha> <private-key>
# <commit-sha> is the full commit id you expect the release to be, typed from your own checkout (git rev-parse HEAD
# after reviewing what you release). The script:
# 1. refuses unless that commit is in this checkout and the tag on origin points to exactly it;
# 2. builds and signs the GitHub-origin dist from that commit of this checkout (scripts/release-sign.sh);
# 3. refuses unless the draft release's CI-built install.sh and bundle contents match the local build (a mismatch means
#    CI or the repo was tampered with, or the build is not reproducible: look before going on);
# 4. after a yes, replaces the draft's assets with the locally built, signed bytes (CI's bytes are never signed);
# 5. after another yes, publishes the draft: only then does releases/latest/download serve it.
# Needs gh (logged in), git, ssh-keygen and bun. docs/RELEASING.md.
set -euo pipefail
[ $# = 3 ] || { echo "usage: $0 <tag> <commit-sha> <private-key>" >&2; exit 2; }
TAG="$1" SHA="$2" KEY="$3"
die() { echo "release-publish: $*" >&2; exit 1; }
for c in gh git ssh-keygen bun; do command -v "$c" >/dev/null 2>&1 || die "$c is required"; done
ROOT="$(builtin cd -- "$(dirname -- "$0")/.." >/dev/null && pwd)"
[[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || die "give the full 40-character commit id"
git -C "$ROOT" cat-file -e "$SHA^{commit}" 2>/dev/null || die "commit $SHA is not in this checkout"
# the tag as origin has it, peeled to its commit; never fetched into this checkout
REMOTE="$(git -C "$ROOT" ls-remote origin "refs/tags/$TAG" "refs/tags/$TAG^{}" | awk '$2 ~ /\^\{\}$/ { p = $1 } $2 !~ /\^\{\}$/ { d = $1 } END { print (p != "" ? p : d) }')"
[ -n "$REMOTE" ] || die "origin has no tag $TAG"
[ "$REMOTE" = "$SHA" ] || die "tag $TAG on origin points to $REMOTE, not $SHA; not signing"
REPO="$(cd "$ROOT" && gh repo view --json nameWithOwner -q .nameWithOwner)"
[ "$(gh release view "$TAG" --repo "$REPO" --json isDraft -q .isDraft)" = true ] || die "$TAG is not a draft release of $REPO"
git --no-pager -C "$ROOT" log -1 --format='releasing %H%n  %s (%an, %ad)' "$SHA"

W="$(mktemp -d)"; trap 'rm -rf "$W"' EXIT
bash "$ROOT/scripts/release-sign.sh" "$KEY" "$SHA" "$W/local" --base "https://github.com/$REPO/releases/latest/download"
gh release download "$TAG" --repo "$REPO" -D "$W/ci" -p install.sh -p claude-cross.tar.gz
# the tar stream, not the .gz: gzip's bytes can differ between machines, the archived files cannot
tsha() { gzip -dc "$1" | if command -v sha256sum >/dev/null 2>&1; then sha256sum; else shasum -a 256; fi | cut -d' ' -f1; }
[ "$(tsha "$W/ci/claude-cross.tar.gz")" = "$(tsha "$W/local/dl/claude-cross.tar.gz")" ] || die "CI's bundle differs from the local build of $SHA; not uploading"
cmp -s "$W/ci/install.sh" "$W/local/install.sh" || die "CI's install.sh differs from the local build of $SHA; not uploading"

read -r -p "Replace the assets of draft $TAG with the local signed build of $SHA? [y/N] " a </dev/tty
case "$a" in y|Y|yes) ;; *) die "nothing uploaded" ;; esac
L="$W/local"
gh release upload "$TAG" --repo "$REPO" --clobber "$L/install.sh" "$L/dl/claude-cross.tar.gz" "$L/dl/claude-cross.tar.gz.sha256" "$L/dl/version.json" "$L/dl/version.json.sig"
read -r -p "Publish $TAG now (it becomes releases/latest for every installer)? [y/N] " a </dev/tty
case "$a" in y|Y|yes) gh release edit "$TAG" --repo "$REPO" --draft=false --latest && echo "published $TAG" ;; *) echo "left $TAG as a draft (signed); publish it with: gh release edit $TAG --draft=false --latest" ;; esac
