# HANDOFF — claudebun

This document describes the repository and deployment workflow without storing live hostnames, IP addresses, usernames, tokens, or private chat IDs. Keep machine-specific values in the local `.env`, `brain/ACCESS.json`, and the deployment host’s secret store.

## What this system is

Claudebun is a Bun and TypeScript bridge between WhatsApp through GOWA, Telegram, and local Claude Code sessions. Messages enter a durable SQLite queue, are processed by per-chat workers, and are delivered through persistent stream-json sessions.

## Main components

- `src/index.ts` starts the daemon, validates access, removes banned channel plugins, and owns the daemon lock.
- `src/server.ts` composes the pipeline, scheduler, channel intakes, and HTTP server.
- `src/http.ts` serves health, internal confirmation, and channel webhook routes.
- `src/session.ts` manages warm Claude sessions and process-tree cleanup.
- `src/claude.ts` builds Claude arguments and a least-privilege child environment.
- `src/enforce.ts` contains hard-deny rules, protected-path checks, and the daemon lock.
- `src/plugin-ban.ts` detects and removes synced channel plugins with containment checks.
- `src/hooks/` implements the fail-closed confirmation hook.
- `src/guard.ts` redacts credentials and personal identifiers from outbound text.
- `src/db.ts` owns SQLite storage, queue deduplication, and retention pruning.

## Security controls

1. Every Bash, Edit, Write, NotebookEdit, and GitHub MCP call from a bot session requires an in-chat approval. The hook fails closed when the service is unavailable.
2. File changes default to confirmation. `.env`, runtime code, scripts, access data, hook code, and settings are protected.
3. Admin child processes receive only `PATH`, `HOME`, `TZ`, `LANG`, and the read-only GitHub credential when configured. The hook reads `data/internal-secret` directly.
4. Synced plugin names are validated as safe single path segments and checked with real paths before deletion.
5. Hard-deny matching normalizes shell quoting and blocks watchdog kills, gate bypasses, nested Claude launches, and channel-plugin activation.
6. `yes all` lasts three minutes, applies only to the same safe command family, and never covers sensitive commands, file changes, or MCP calls.
7. WhatsApp webhooks use a header token or GOWA HMAC-SHA256 signature. Secrets are not placed in URLs.
8. Public `/health` returns only `{ "ok": true }`. Version and security details require the internal secret.
9. Message and upload metadata are pruned by the configured retention periods during heartbeat runs.
10. Update and watchdog scripts stop only the daemon PID. They do not use broad command-line pattern kills.

## Deployment

1. Copy `.env.example` to `.env` and set unique webhook, Telegram, and GOWA credentials. Do not use the example GOWA password.
2. Put the owner’s exact WhatsApp and Telegram IDs in `brain/ACCESS.json`.
3. Keep `PORT` private to the Docker bridge or a host firewall. If binding `0.0.0.0`, allow SSH and deny public access to the daemon port.
4. Start GOWA with `docker compose up -d gowa`. Compose configures signed webhook delivery.
5. Run `bun test` before enabling the watchdog.
6. Run `scripts/install.sh` on the deployment host to install the watchdog and heartbeat schedule.

## Operations

- Tests: `bun test`
- Manual update: `bash scripts/update.sh`
- Pair WhatsApp: `bash scripts/pair.sh <full-international-number>`
- Logs: `data/server.log`, `data/watchdog.log`, and `data/update.log`
- Local health: `curl -s http://127.0.0.1:${PORT:-4000}/health`

Never commit `.env`, `brain/ACCESS.json`, `data/`, uploads, or live infrastructure facts. Rotate any credential that appears in chat, logs, shell history, or a repository.
