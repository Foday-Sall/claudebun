#!/usr/bin/env bash
# heartbeat.sh — cron entry that runs the agent's periodic self-check
# (bun run src/index.ts --heartbeat). The TS side runs the checklist in
# brain/HEARTBEAT.md through Claude and forwards urgent alerts to admins.
set -u
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
# shellcheck disable=SC1091
# .env is loaded by src/config.ts; sourcing it here would execute its values.
mkdir -p data
{
  echo "=== $(date -u '+%Y-%m-%dT%H:%M:%SZ') heartbeat tick ==="
  bun run src/index.ts --heartbeat
} >> data/heartbeat.log 2>&1
