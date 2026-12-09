# HANDOFF — claudebun / claude-chat

State as of 2026-12-10. Repo: github.com/Foday-Sall/claudebun (main @ 8bea907).
Live: ubuntu@15.237.148.192:/home/ubuntu/claude-chat (same commit, systemd user
unit `claude-chat.service` → scripts/watchdog.sh → tmux `claude-chat` →
`bun run src/index.ts`, port 4000). All work below is shipped, tested (136/136)
and running on the VPS.

## What this system is

Personal AI agent bridge: WhatsApp (GOWA REST, docker container `claude-whatsapp-gowa`)
+ Telegram (own long-polling via BOT token, `src/channels/telegram.ts`). Bun +
TypeScript, `bun:sqlite` (data/agent.db), zero npm deps, zero build steps.
Messages → durable SQLite queue → per-chat serial workers → persistent
stream-json claude sessions (warm, auto-compacted after ~30 turns).

## Architecture after the v1.7 refactor (commit 8bea907)

```
src/index.ts        boot: env, fail-closed ACCESS.json check, plugin sweep,
                   daemon lock, telegram polling start, signal handlers
src/server.ts       59-line composition root (deps → pipeline → intakes → http)
src/pipeline.ts     durable queue, deliver(), delta brain push, compaction,
                   SCHEDULE extraction, Bash-confirm answers, admit()
src/whatsapp-intake.ts  GOWA events: validate → enqueue → "ok" (ack in ms)
src/telegram-intake.ts  TG updates (poll or webhook) → enqueue
src/http.ts         Bun.serve: /health, /internal/confirm, both webhooks
src/scheduler-loop.ts   fires due SCHEDULE tasks into chat queues
src/session.ts      warm claude sessions (spawn args, brainHash+contactHash)
src/claude.ts       one-shot `claude -p`, model routing (chit-chat → haiku)
src/enforce.ts      hard rules in code (see below)
src/plugin-ban.ts   claude.ai-synced channel-plugin detection + physical removal
src/hooks/          PreToolUse Bash-confirmation gate (fail-closed)
src/guard.ts        outbound secret/PII redaction (redactSecrets)
scripts/secret-scan  pre-commit + CI secret gate
```

## Everything enforced in CODE (never just prose)

1. **Channel plugins banned** — static list (telegram@claude-plugins-official,
   whatsapp@gowa) forced off via `--settings` on EVERY claude spawn
   (pluginSettingsArg), plus content-based detection of claude.ai-synced
   plugins (random UUID names) whose manifest mentions telegram/whatsapp/
   grammy/gowa/messaging bridge → directory deleted on boot + manifest pruned.
   Hook hard-denies install/enable commands. This fixed the "second text never
   gets a reply" bug (a synced TG bridge plugin was stealing getUpdates → 409).
2. **Single daemon** — data/daemon.lock pid file; second start refuses.
3. **Protected files** (.claude/settings.json, CLAUDE.md, brain/ACCESS.json,
   data/internal-secret, src/hooks/, scripts/watchdog.sh, scripts/update.sh) —
   edits require the owner's in-chat "yes" (PreToolUse hook, fail-closed).
4. **Bash gate** — every Bash call POSTs to /internal/confirm (x-internal-secret),
   chat gets the exact command, yes/no/yes-all (10 min) resolves it; timeout =
   deny. BASH_CONFIRM=0 and secret reads are hard-denied.
5. **Outbound scrubbing** — tokens (ghp_, sk-, xoxb-), private keys, the
   daemon-hook shared secret (any encoding), admin phone/chat ids redacted from
   every reply AND from confirmation prompts. Pre-commit + CI scan commits.
6. **Watchdog circuit breaker** — chats with repeated claude timeouts are
   refused until cooldown//new; whole process tree killed on timeout.
7. **Fail-closed admission** — empty/placeholder brain/ACCESS.json → daemon
   refuses to start; strangers rate-limited; replyMode all/mute/whitelist.

## Perf fixes in v1.7 (all measured)

- **Recall was scanning every chat's history**: FTS now stores
  `chat_key = "channel:chatId"` and recall filters INSIDE the MATCH expression
  (`chat_key:"telegram:123" AND (...)`). Benchmark on 100k messages:
  79ms → 2.3ms hit case, 79ms → 0.06ms no-hit. Real VPS DB: 0.5ms. Migration
  `fts_v3` rebuilds the index on first boot after pull (messages table is the
  source of truth — nothing lost; VPS verified 190=190).
- **Whole-brain resend on any change**: warm sessions now get ONLY the changed
  block — brain (facts/memory/style) XOR contact playbook; nothing changed →
  no push at all; summary never rides the delta (compaction respawns instead).
- **CLAUDE.md trimmed** 11.9KB → 7.1KB (~3k → ~1.7k tokens saved per session),
  every rule kept, duplicated plugin sections merged.

## Operating it

- Deploy from anywhere: push to GitHub, then on VPS:
  `cd ~/claude-chat && bash scripts/update.sh` (pulls, runs `bun test`,
  restarts only if green; git remote needs a valid PAT once, see below).
  In-chat: `/update` does the same. Watch `data/update.log`.
- Logs: `data/server.log` (daemon), `data/watchdog.log` (restarts),
  `journalctl --user -u claude-chat -f`.
- Tests: `bun test` (136, incl. end-to-end hook + confirm-flow + FTS + delta).
- Secrets: `.env` (PORT=4000, TELEGRAM_BOT_TOKEN, TELEGRAM_MODE=poll,
  WEBHOOK_TOKEN, GITHUB_PAT), `data/internal-secret` (auto-generated),
  `brain/ACCESS.json` is gitignored (real admin ids).
- GitHub deploys need a PAT: `git remote set-url origin
  https://x-access-token:<PAT>@github.com/Foday-Sall/claudebun.git` (set it,
  pull, then clear it back to the plain URL to keep the token off disk).

## Known open items

- Files still over the 150-line guideline (acceptable, one responsibility
  each): pipeline.ts (~500, the deliver path), commands.ts (586), db.ts (~460),
  memory.ts (~374), session.ts (~365). server.ts itself went 819 → 59.
- The claude.ai account re-syncs the Telegram plugin periodically; the boot
  sweep deletes it on every daemon start (log line: "[security] removed
  channel-capable synced plugin…"). Working as designed.
- Telegram 409s: gone since the plugin ban (frozen count in server.log);
  if they return, look for another getUpdates consumer with the same token.
- `~/.claude/settings.json` still has egm@egm and ecc@ecc enabled — verified
  not channel pollers; harmless so far.

## Test the phone flow after any deploy

Send 2–3 texts in a row on Telegram AND WhatsApp: every one must reply.
Check `curl -s localhost:4000/health` → `{"ok":true,"version":"1.6.0",…}` and
`grep -c 409 data/server.log` stays constant between two reads.
