#!/usr/bin/env bash
# Makes an offline release signing key: scripts/release-keygen.sh <private-key-path> [--no-passphrase]
# ed25519 in OpenSSH format, passphrase-protected, made by ssh-keygen (OpenSSH 8.1 or later: preinstalled on macOS and
# on Linux distributions; nothing to install, unlike OpenSSL 3 on macOS). Run it on the owner's own machine, never in CI.
# The private key must stay out of every repository: a path inside a git work tree is refused.
# Prints the key's entry for plugin/release-keys.json on stdout and what to do next on stderr. docs/RELEASING.md.
# --no-passphrase: throwaway test keys only.
set -euo pipefail
usage() { echo "usage: $0 <private-key-path> [--no-passphrase]" >&2; exit 2; }
[ $# -ge 1 ] && [ $# -le 2 ] || usage
[ $# = 1 ] || [ "$2" = --no-passphrase ] || usage
KEY="$1"
command -v ssh-keygen >/dev/null 2>&1 || { echo "ssh-keygen (OpenSSH) is required" >&2; exit 1; }
[ ! -e "$KEY" ] && [ ! -e "$KEY.pub" ] || { echo "$KEY or $KEY.pub already exists; refusing to overwrite a key" >&2; exit 1; }
DIR="$(dirname -- "$KEY")"
[ -d "$DIR" ] || { echo "no directory $DIR" >&2; exit 1; }
if git -C "$DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "refusing: $DIR is inside a git work tree; keep the private key out of every repository" >&2; exit 1
fi
NOW="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
NOPASS=()
[ "${2:-}" != --no-passphrase ] || NOPASS=(-N "")
ssh-keygen -q -t ed25519 -a 100 -C "crosstalk-release-${NOW%%T*}" -f "$KEY" ${NOPASS[@]+"${NOPASS[@]}"}
FPR="$(ssh-keygen -lf "$KEY.pub" | awk '{print $2}')"
PUB="$(cut -d' ' -f1,2 "$KEY.pub") crosstalk-release-${NOW%%T*}"
printf '{ "id": "%s", "publicKey": "%s", "validFrom": "%s" }\n' "$FPR" "$PUB" "$NOW"
cat >&2 <<EOF

Made $KEY (private: keep it offline, see docs/RELEASING.md) and $KEY.pub.
Fingerprint: $FPR
Next: put the entry above into plugin/release-keys.json ("keys" for the first or a planned key, "next" for the
pre-committed successor), print the fingerprint in README.md, commit, and release.
EOF
