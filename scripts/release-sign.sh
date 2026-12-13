#!/usr/bin/env bash
# Builds and signs an installer dist offline, from a commit of this local checkout:
#   scripts/release-sign.sh <private-key> <commit-sha> <out-dir> [--base URL] [--hub URL|none]
# It never signs files it did not build. It checks out <commit-sha> (the full 40-hex id, which you type from your own
# checkout, already present here, never fetched) into a throwaway worktree and runs that commit's build-dist.sh into
# <out-dir> (new or empty), with --base/--hub passed through, for example --base https://<hub> --hub https://<hub>.
# Then it writes <out-dir>/dl/version.json.sig: the canonical statement (plugin/src/release.ts has the format) and its
# SSHSIG, made with `ssh-keygen -Y sign -n crosstalk-release` (asks for the key's passphrase). Deploy <out-dir>'s bytes
# as they are. Never sign files downloaded from a server or CI: a compromised origin would get its own bundle signed.
# CROSS_REVOKE=<key-id,...>  revokes keys in this release (its bundle's release-keys.json must list them as revoked).
# CROSS_PROMOTE=<key-id>     hands trust to that key (its bundle must pin it in "keys"); signing with the pinned "next"
#                            key requires promoting itself. CROSS_SIGNED_AT overrides the time (tests).
# Checks the result with ssh-keygen and with the clients' verifier, against the release-keys.json of the previous v* tag
# (what the clients that update to this release pin), before anything is written.
set -euo pipefail
die() { echo "release-sign: $*" >&2; exit 1; }
[ $# -ge 3 ] || { echo "usage: $0 <private-key> <commit-sha> <out-dir> [--base URL] [--hub URL|none]" >&2; exit 2; }
KEY="$1" SHA="$2" OUT="$3"; shift 3
for f in "$KEY" "$KEY.pub"; do [ -f "$f" ] || die "missing $f"; done
for c in git ssh-keygen bun; do command -v "$c" >/dev/null 2>&1 || die "$c is required"; done
ROOT="$(builtin cd -- "$(dirname -- "$0")/.." >/dev/null && pwd)"
[[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || die "give the full 40-character commit id, as your checkout shows it (git rev-parse HEAD)"
git -C "$ROOT" cat-file -e "$SHA^{commit}" 2>/dev/null || die "commit $SHA is not in this checkout"
[ ! -e "$OUT" ] || [ -z "$(ls -A "$OUT")" ] || die "$OUT is not empty"
mkdir -p "$OUT"; OUT="$(builtin cd -- "$OUT" && pwd)"
sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }
ID='SHA256:[A-Za-z0-9+/]{43}'
LINE="$(ssh-keygen -lf "$KEY.pub")"
case "$LINE" in *"(ED25519)") ;; *) die "$KEY is not an ed25519 key" ;; esac
KID="$(printf '%s\n' "$LINE" | awk '{print $2}')"
REVOKED="${CROSS_REVOKE:-}" PROMOTE="${CROSS_PROMOTE:-}"
[ -z "$REVOKED" ] || [[ "$REVOKED" =~ ^$ID(,$ID)*$ ]] || die "CROSS_REVOKE must be key ids, comma separated"
[ -z "$PROMOTE" ] || [[ "$PROMOTE" =~ ^$ID$ ]] || die "CROSS_PROMOTE must be a key id"
[[ ",$REVOKED," != *",$KID,"* ]] || die "cannot sign with a key this release revokes"

W="$(mktemp -d)"
trap 'git -C "$ROOT" worktree remove --force "$W/src" >/dev/null 2>&1 || true; rm -rf "$W"' EXIT
git -C "$ROOT" worktree add -q --detach "$W/src" "$SHA"
echo "building $(git --no-pager -C "$ROOT" log -1 --format='%H %s' "$SHA")" >&2
(builtin cd "$W/src" && unset CROSS_DIST_ALLOW_DIRTY CROSS_DIST_RELEASE_KEYS && bash scripts/build-dist.sh "$@" "$OUT" >&2)
TAR="$OUT/dl/claude-cross.tar.gz" INST="$OUT/install.sh" VJ="$OUT/dl/version.json"
VERSION="$(sed -n 's/.*"version" *: *"\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\)".*/\1/p' "$VJ")"
[ -n "$VERSION" ] || die "no x.y.z version in $VJ"
AT="${CROSS_SIGNED_AT:-$(date -u +%Y-%m-%dT%H:%M:%SZ)}"
printf 'crosstalk-release-v1\nversion=%s\ntarball-sha256=%s\ninstaller-sha256=%s\nsigned-at=%s\nkey-id=%s\nrevoked=%s\npromote=%s\n' \
  "$VERSION" "$(sha256 "$TAR")" "$(sha256 "$INST")" "$AT" "$KID" "$REVOKED" "$PROMOTE" > "$W/statement"
cat "$W/statement" >&2
ssh-keygen -Y sign -f "$KEY" -n crosstalk-release "$W/statement" >&2
printf 'crosstalk-release %s\n' "$(cut -d' ' -f1,2 "$KEY.pub")" > "$W/allowed"
ssh-keygen -Y verify -f "$W/allowed" -I crosstalk-release -n crosstalk-release -s "$W/statement.sig" < "$W/statement" >/dev/null \
  || die "the signature does not verify; nothing written"
cat "$W/statement" "$W/statement.sig" > "$W/version.json.sig"
# The clients' check: the keys the previous release pins (the first keyed release: just this key), then the bundle
# carrying the chain of trust on (it pins the key trust goes to and every revocation), as install.sh does.
PREV="$(git -C "$ROOT" describe --tags --abbrev=0 --match 'v[0-9]*' "$SHA^" 2>/dev/null || true)"
if [ -n "$PREV" ] && git -C "$ROOT" show "$PREV:plugin/release-keys.json" 2>/dev/null | grep -q '"id"'; then
  git -C "$ROOT" show "$PREV:plugin/release-keys.json" > "$W/keys.json"
  echo "checking against the keys pinned by $PREV" >&2
else
  printf '{"keys":[{"id":"%s","publicKey":"%s","validFrom":"1970-01-01T00:00:00Z"}],"next":null,"revoked":[]}\n' "$KID" "$(cut -d' ' -f1,2 "$KEY.pub")" > "$W/keys.json"
  echo "no earlier release pins a key: checking against this key alone" >&2
fi
mkdir "$W/x" && tar -xzf "$TAR" -C "$W/x" plugin/release-keys.json plugin/.claude-plugin/plugin.json
V="$W/src/plugin/src/release.ts"
(builtin cd "$W" && bun --no-env-file "$V" verify --keys keys.json --sig version.json.sig --tarball "$TAR" >/dev/null \
  && bun --no-env-file "$V" check-bundle --keys keys.json --sig version.json.sig --bundle x) || die "the clients' verifier refuses this release; nothing signed is left in $OUT"
mv "$W/version.json.sig" "$OUT/dl/version.json.sig"
echo "signed $VERSION ($SHA) with $KID: deploy $OUT as it is"
