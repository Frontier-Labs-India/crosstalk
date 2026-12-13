#!/usr/bin/env bash
# Daily SQLite online backup; keeps 14 days. Needs the sqlite3 CLI.
set -euo pipefail
DIR=/var/backups/claude-cross
sqlite3 /var/lib/claude-cross/hub.db ".backup $DIR/hub-$(date +%F).db"
find "$DIR" -name 'hub-*.db' -mtime +14 -delete
