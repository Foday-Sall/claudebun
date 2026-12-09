#!/usr/bin/env bash
# watchdog.sh — keeps the claude-chat server alive.
# Runs the server inside tmux session "claude-chat" and restarts it whenever
# the /health endpoint stops answering. Designed to be run by systemd
# (claude-chat.service) or directly in tmux.
set -u
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SESSION="claude-chat"
cd "$ROOT"
# Read PORT from .env without sourcing it (sourcing would execute its values).
PORT="$(grep -E '^PORT=' .env 2>/dev/null | tail -1 | cut -d= -f2 | tr -d '\r')"
PORT="${PORT:-4000}"
mkdir -p data

log() { echo "$(date -u '+%Y-%m-%dT%H:%M:%SZ') [watchdog] $*" >> "$ROOT/data/watchdog.log"; }

# Never run two watchdogs.
if [ -f data/watchdog.pid ] && kill -0 "$(cat data/watchdog.pid)" 2>/dev/null \
   && [ "$(cat data/watchdog.pid)" != "$$" ]; then
  echo "watchdog already running (pid $(cat data/watchdog.pid))"; exit 0
fi
echo $$ > data/watchdog.pid
trap 'rm -f data/watchdog.pid' EXIT

while true; do
  if curl -sf "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1; then
    sleep 15
    continue
  fi
  log "health check failed on :${PORT} — (re)starting tmux session ${SESSION}"
  tmux kill-session -t "$SESSION" 2>/dev/null
  # Belt-and-braces: a hard-killed server can leave orphan claude sessions
  # (they run in their own process groups, detached from tmux). Reap any that
  # belong to this repo before starting fresh. The graceful path (SIGHUP →
  # sessions.killAll) already handles normal restarts.
  sleep 1
  pkill -f -- "--input-format stream-json" 2>/dev/null || true
  sleep 2
  tmux new-session -d -s "$SESSION" -x 220 -y 50 \
    "cd '$ROOT' && exec bun run src/index.ts >> data/server.log 2>&1"
  # Give it time to boot before the next health probe.
  sleep 20
done
