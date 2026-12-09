#!/usr/bin/env bash
# hooks/bash-confirm.sh — Claude Code PreToolUse wrapper for Bash.
#
# Registered in .claude/settings.json (matcher "Bash"). It runs the real
# hook (bash-confirm.ts, a Bun script) and enforces FAIL-CLOSED semantics:
#
#   - bun not found           → exit 2 (block the tool call)
#   - the TS hook crashes     → exit 2 (block the tool call)
#   - the TS hook exits 0     → pass its JSON decision through verbatim
#     ({"permissionDecision":"allow"|"deny"} — or no output = no opinion,
#     e.g. when not spawned by the bot)
#
# Claude Code treats PreToolUse exit code 2 as "block with stderr as reason",
# so any failure path denies the command instead of letting it run.
set -u

# Resolve the repo root: $CLAUDE_PROJECT_DIR when Claude Code sets it,
# otherwise relative to this script (it lives in src/hooks/).
ROOT="${CLAUDE_PROJECT_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
HOOK="$ROOT/src/hooks/bash-confirm.ts"

BUN="$(command -v bun 2>/dev/null || true)"
if [ -z "$BUN" ] && [ -x "$HOME/.bun/bin/bun" ]; then BUN="$HOME/.bun/bin/bun"; fi
if [ -z "$BUN" ]; then
  echo "bash-confirm: bun not found — denying (fail closed)" >&2
  exit 2
fi
if [ ! -f "$HOOK" ]; then
  echo "bash-confirm: hook script missing at $HOOK — denying (fail closed)" >&2
  exit 2
fi

# Run the hook; keep stderr out of the protocol (it goes to a debug log).
# data/ may not exist on a fresh checkout — create it (the server owns it).
mkdir -p "$ROOT/data" 2>/dev/null || true
ERRLOG="$ROOT/data/hook.log"
OUT="$("$BUN" "$HOOK" 2>>"$ERRLOG")"
CODE=$?

if [ "$CODE" -ne 0 ]; then
  echo "bash-confirm: hook exited $CODE — denying (fail closed); see data/hook.log" >&2
  exit 2
fi
# Pass the (possibly empty) JSON decision through untouched.
printf '%s' "$OUT"
exit 0
