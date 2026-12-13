#!/usr/bin/env bash
# Records a Claude Code version as tested: scripts/update-tested-with.sh <x.y.z> [file]
# Sets claudeCode.testedLatest to <x.y.z> and testedOn to today (UTC) in plugin/tested-with.json (or [file]); min is kept.
# Run it after scripts/e2e.sh passes on that version (the VPS compat timer records its results in the same shape).
set -euo pipefail
V="${1:-}" F="${2:-$(builtin cd -- "$(dirname -- "$0")/.." >/dev/null && pwd)/plugin/tested-with.json}"
[[ "$V" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "usage: $0 <x.y.z> [file]" >&2; exit 2; }
MIN="$(sed -n 's/.*"min": *"\([0-9][0-9.]*\)".*/\1/p' "$F")"
[[ "$MIN" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "no claudeCode.min in $F" >&2; exit 1; }
printf '{"claudeCode":{"min":"%s","testedLatest":"%s","testedOn":"%s"}}\n' "$MIN" "$V" "$(date -u +%F)" > "$F.tmp"
mv "$F.tmp" "$F"
echo "tested-with: Claude Code $MIN to $V"
