#!/usr/bin/env bash
# update.sh — self-update: pull latest code, run tests, restart via watchdog.
# Used by cron/manual runs; the in-chat /update command does the same inline.
set -u
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
mkdir -p data
{
  echo "=== $(date -u '+%Y-%m-%dT%H:%M:%SZ') self-update ==="
  if [ ! -d .git ]; then
    echo "not a git checkout — nothing to pull"
    exit 0
  fi
  git pull --ff-only || { echo "pull failed — leaving the running agent alone"; exit 1; }
  if [ -d tests ]; then
    echo "=== bun test ==="
    if bun test; then
      echo "tests green — restarting server"
    else
      echo "tests FAILED — keeping the old process alive"
      exit 1
    fi
  else
    echo "no local tests/ — skipping suite, restarting server"
  fi
  tmux kill-session -t claude-chat 2>/dev/null || true
  pkill -f "bun run src/index.ts" 2>/dev/null || true
  # Orphaned claude sessions from a hard kill (graceful SIGHUP handles the rest).
  sleep 1
  pkill -f -- "--input-format stream-json" 2>/dev/null || true
} >> data/update.log 2>&1
