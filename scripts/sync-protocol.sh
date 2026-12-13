#!/usr/bin/env bash
# The plugin is installed on its own, so it carries a copy of the shared protocol modules.
set -euo pipefail
cd "$(dirname "$0")/.."
for f in frames secrets; do cp protocol/$f.ts plugin/src/protocol/$f.ts; done
