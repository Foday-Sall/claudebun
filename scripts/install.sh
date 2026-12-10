#!/usr/bin/env bash
# install.sh — one-command VPS bootstrapper for claude-chat.
# Idempotent: safe to re-run. Installs Bun + Claude CLI if missing, inits
# .env and brain/ACCESS.json, runs the test suite, and wires up the
# watchdog (systemd user unit, or tmux fallback) plus the heartbeat cron.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

log() { printf '\033[1;32m[install]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[install]\033[0m %s\n' "$*" >&2; }

# --- Bun ---------------------------------------------------------------------
if ! command -v bun >/dev/null 2>&1; then
  log "installing Bun…"
  curl -fsSL https://bun.sh/install | bash
  export PATH="$HOME/.bun/bin:$PATH"
fi
log "bun $(bun --version) at $(command -v bun)"

# --- Claude CLI ---------------------------------------------------------------
if ! command -v claude >/dev/null 2>&1 && [ ! -x "$HOME/.local/bin/claude" ]; then
  log "installing Claude Code…"
  curl -fsSL https://claude.ai/install.sh | bash || npm install -g @anthropic-ai/claude-code
fi
CLAUDE_BIN="$(command -v claude || echo "$HOME/.local/bin/claude")"
log "claude at $CLAUDE_BIN ($("$CLAUDE_BIN" --version 2>/dev/null | head -1))"

# --- Config & state ------------------------------------------------------------
mkdir -p data uploads

if [ ! -f .env ]; then
  cp .env.example .env
  # Generate the secrets the server needs out of the box.
  if command -v openssl >/dev/null 2>&1; then
    WT="$(openssl rand -hex 24)"; TS="$(openssl rand -hex 16)"
    sed -i.bak "s|^WEBHOOK_TOKEN=.*|WEBHOOK_TOKEN=$WT|; s|^TELEGRAM_WEBHOOK_SECRET=.*|TELEGRAM_WEBHOOK_SECRET=$TS|" .env && rm -f .env.bak
  fi
  warn "created .env with generated webhook secrets — EDIT IT NOW:"
  warn "  TELEGRAM_BOT_TOKEN (from @BotFather), GOWA_BASIC_AUTH_PASSWORD"
else
  log ".env already exists — leaving it alone"
fi

# --- Brain (private, gitignored) ---------------------------------------------
mkdir -p brain/contacts
for f in ACCESS.json USER.md MEMORY.md HEARTBEAT.md STYLE.md; do
  if [ ! -f "brain/$f" ]; then
    cp "brain/$(echo "$f" | sed 's/\.json$/.example.json/; s/\.md$/.example.md/')" "brain/$f"
    warn "created brain/$f from the example — edit it with your details"
  fi
done

# --- GOWA container (WhatsApp bridge) -----------------------------------------
if ! curl -sf -u "${GOWA_BASIC_AUTH_USER:-admin}:${GOWA_BASIC_AUTH_PASSWORD:-}" \
     "${GOWA_URL:-http://127.0.0.1:3011}/devices" >/dev/null 2>&1 \
   && command -v docker >/dev/null 2>&1; then
  if [ -z "${GOWA_BASIC_AUTH_PASSWORD:-}" ] || [ "${GOWA_BASIC_AUTH_PASSWORD:-}" = "changeme" ]; then
    warn "GOWA_BASIC_AUTH_PASSWORD is empty or still the example value — refusing to start GOWA"
  else
    log "starting GOWA WhatsApp bridge (docker compose)…"
    docker compose up -d 2>/dev/null || docker-compose up -d || warn "GOWA did not start — check docker"
  fi
fi

# --- Tests (dev only — skipped when tests/ is absent) --------------------------
if [ -d tests ]; then
  log "running bun test…"
  if bun test; then
    log "tests green"
  else
    warn "tests FAILED — fix before going live (continuing setup anyway)"
  fi
fi

# --- Watchdog -------------------------------------------------------------------
mkdir -p "$HOME/.config/systemd/user" 2>/dev/null || true
if command -v systemctl >/dev/null 2>&1 \
   && mkdir -p "$HOME/.config/systemd/user" 2>/dev/null; then
  cat > "$HOME/.config/systemd/user/claude-chat.service" <<EOF
[Unit]
Description=claude-chat watchdog (keeps the agent server alive)

[Service]
ExecStart=$ROOT/scripts/watchdog.sh
Restart=always
RestartSec=10

[Install]
WantedBy=default.target
EOF
  systemctl --user daemon-reload
  systemctl --user enable --now claude-chat.service 2>/dev/null \
    && log "watchdog: systemd user unit claude-chat.service started" \
    || { warn "systemd user unit failed — falling back to tmux watchdog"; FALLBACK_TMUX=1; }
  # Keep the user manager alive after SSH logout (best effort, needs no sudo on most boxes).
  loginctl enable-linger "$USER" 2>/dev/null || true
else
  FALLBACK_TMUX=1
fi

if [ "${FALLBACK_TMUX:-0}" = "1" ]; then
  tmux kill-session -t claude-chat-watchdog 2>/dev/null || true
  tmux new-session -d -s claude-chat-watchdog "$ROOT/scripts/watchdog.sh"
  log "watchdog: tmux session claude-chat-watchdog started"
fi

# --- Heartbeat cron ---------------------------------------------------------------
INTERVAL="$(grep -oP '^HEARTBEAT_INTERVAL_MIN=\K.*' .env 2>/dev/null || echo 60)"
INTERVAL="${INTERVAL:-60}"
case "$INTERVAL" in
  5|10|15|20|30) CRON="*/$INTERVAL * * * *" ;;
  *)             CRON="0 * * * *" ;;
esac
JOB="$CRON $ROOT/scripts/heartbeat.sh"
if command -v crontab >/dev/null 2>&1; then
  (crontab -l 2>/dev/null | grep -v 'scripts/heartbeat.sh'; echo "$JOB") | crontab -
  log "heartbeat cron installed: $JOB"
else
  warn "crontab unavailable — run scripts/heartbeat.sh from your own scheduler"
fi

# --- Pre-commit secret gate ------------------------------------------------------
# Every `git commit` in this checkout runs scripts/secret-scan.ts on the staged
# files: real tokens (ghp_, sk-, xoxb-, keys) and the admin's personal IDs
# block the commit. CI runs the same scanner with --all.
if [ -d .git ]; then
  mkdir -p .git/hooks
  HOOK=".git/hooks/pre-commit"
  if ! grep -q secret-scan "$HOOK" 2>/dev/null; then
    printf '#!/usr/bin/env bash\nexec bun "$(git rev-parse --show-toplevel)/scripts/secret-scan.ts" "$@"\n' > "$HOOK"
    chmod +x "$HOOK"
    log "pre-commit secret gate installed (.git/hooks/pre-commit)"
  fi
fi

# --- Next steps ---------------------------------------------------------------------
log "done. Next steps:"
echo "  0) firewall: allow SSH, deny public access to PORT (${PORT:-4000}); GOWA reaches it through Docker"
echo "  1) edit .env (TELEGRAM_BOT_TOKEN from @BotFather, GOWA_BASIC_AUTH_PASSWORD)"
echo "  2) pair WhatsApp with a CODE (no QR):  bash scripts/pair.sh <your-number>"
echo "  3) put your number/chat-id in brain/ACCESS.json admins"
echo "  4) then just message the bot on WhatsApp or Telegram — that's it."
echo "     health: curl -s localhost:${PORT:-4000}/health"
