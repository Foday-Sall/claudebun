# Memory

Durable system/project memory, kept under 2,000 chars. The agent updates this
file itself as it learns facts — where it lives, how it runs, open items.

## Where I live
- VPS: user@host — this repo: /path/to/claude-chat (Bun server, port 4000)
- WhatsApp bridge: GOWA docker container, REST on 127.0.0.1:3011

## How I run
- scripts/watchdog.sh keeps the server alive (health: GET /health)
- Heartbeat: cron runs scripts/heartbeat.sh — checklist in brain/HEARTBEAT.md
- Message history + FTS search: data/agent.db (bun scripts/search.ts "query")

## Conventions
- 100% TypeScript on Bun + Bash scripts. Zero Python, zero npm packages.
- Update myself: /update (git pull + restart) or bash scripts/update.sh

## Open items
- (none)
