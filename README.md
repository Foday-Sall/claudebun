<div align="center">

# 🤖 claudebun

**A Claude Code agent for your terminal, with optional WhatsApp & Telegram channels.**

A Hermes-style personal AI agent built around the local `claude` CLI.
It remembers your conversations (SQLite FTS5), runs scheduled triggers
("in 5 minutes, deploy it"), installs its own skills & MCP servers,
files you send it, reads them, and never forgets.

[![Claude](https://img.shields.io/badge/Claude-Code%20CLI-D97757?style=flat-square&logo=anthropic&logoColor=white)](https://claude.com/claude-code)
[![TypeScript](https://img.shields.io/badge/TypeScript-100%25-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Bun](https://img.shields.io/badge/Bun-runtime-000000?style=flat-square&logo=bun&logoColor=white)](https://bun.sh)
[![SQLite](https://img.shields.io/badge/SQLite-FTS5%20memory-003B57?style=flat-square&logo=sqlite&logoColor=white)](https://sqlite.org)
[![WhatsApp](https://img.shields.io/badge/WhatsApp-pairing%20code-25D366?style=flat-square&logo=whatsapp&logoColor=white)](https://github.com/aldinokemal/go-whatsapp-web-multidevice)
[![Telegram](https://img.shields.io/badge/Telegram-Bot%20API-26A5E4?style=flat-square&logo=telegram&logoColor=white)](https://core.telegram.org/bots/api)
[![Docker](https://img.shields.io/badge/Docker-GOWA%20bridge-2496ED?style=flat-square&logo=docker&logoColor=white)](https://www.docker.com)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow?style=flat-square)](LICENSE)

[![zero deps](https://img.shields.io/badge/dependencies-zero-10b981?style=flat-square)](https://bun.sh)
[![build steps](https://img.shields.io/badge/build%20steps-none-10b981?style=flat-square)](bunfig.toml)
[![guardrails](https://img.shields.io/badge/guardrails-code%20enforced-f43f5e?style=flat-square)](src/guard.ts)

</div>

---

## What you get

| | |
|---|---|
| ⚡ **Fast by design** | Persistent stream-json Claude sessions — no cold start per message, warm prompt cache, one MCP handshake per session. Instant "on it…" acks, live `… running tests` progress notes, haiku for chit-chat and sonnet/opus for real work |
| 🖥 **Local coding mode** | `bun run src/index.ts --interactive` gives you a persistent coding agent without starting Telegram or WhatsApp polling |
| 💬 **Two channels, one brain** | WhatsApp (via GOWA) + Telegram, same agent, same memory |
| 🔑 **No-QR WhatsApp pairing** | `bash scripts/pair.sh <number>` → get a code → type it into WhatsApp. Done |
| 🧠 **It remembers everything** | Every message ever sent/received is in SQLite with a full-text (FTS5) index, plus an exact **facts** table (numbers, names, configs). Ask "what did we say about X last month" — it searches and answers |
| 👥 **Per-contact playbooks** | Tell it "when my mom texts, keep it short and formal" — it writes `brain/contacts/<number>.md`, loaded automatically for that sender only |
| 🎛 **Reply modes** | `/replymode all` → replies to anyone (strangers rate-limited) · `mute` → guests silenced · `whitelist` (default). **Enforced in code, not by prompt** |
| 🛡 **Hard guardrails** | Outbound credential redaction (tokens/keys never reach a chat), brain-file budgets hard-enforced at load, guests never see MEMORY/facts, path-traversal-safe commands |
| ⚡ **Triggers** | Say *"in 5 minutes check the deploy"* or `/trigger daily 09:00 report`. It schedules itself and messages you when done |
| 🗜 **Sessions never bloat** | Conversations auto-compact into summaries after ~30 turns — detached, so the next message never waits for the summary. Context stays small, continuity stays |
| 📨 **Nothing is ever lost** | Inbound messages are committed to a SQLite queue before the webhook acks; a crash replays them. Telegram's offset commits only after the update is durably queued; redelivery is deduped |
| 🔪 **Clean kills** | A timed-out turn kills claude AND every process it spawned (setsid process groups) — no orphan `bun`/`curl`/shell leftovers |
| 📎 **Files** | Send photos/docs/voice from either app — saved, indexed, remembered, and readable by the agent |
| 🛠 **Self-managing** | Installs its own skills (`/skill install <repo>`), MCP servers (`/mcp add`), updates itself (`/update`), restarts itself (`/restart`) |
| 🐙 **GitHub tools built in** | PAT-backed GitHub MCP and `gh` CLI. GitHub writes require a fresh terminal approval; guests get NO tools |
| 🧑 **Human in the loop** | Approve once, always allow an exact safe command/tool, or deny. Installs, GitHub writes, WhatsApp sends, and contact actions always require a fresh one-time approval |
| 📚 **Knows its own stack** | Full GOWA (WhatsApp bridge) API reference vendored at `docs/gowa-api.md` — the agent reads it before touching the gateway |
| 🔐 **Access control** | `brain/ACCESS.json` — admins get full tool access, guests get plain chat (no tools, scrubbed env). Hot-reloaded, no restart |
| 🩺 **Heartbeat** | Cron self-checks (health, WhatsApp link, disk, logs) with alerts pushed to your chats |
| 🧰 **Lean by default** | Bun/TypeScript with no required npm dependencies; install extra tools or packages when needed, with terminal approval |

## Local coding-agent mode

After installing Bun and authenticating `claude`, start the local agent:

```bash
bun run src/index.ts --interactive
```

This mode stays in the terminal and does not start Telegram or WhatsApp polling.
When a tool needs approval, choose **1** to approve once, **2** to always allow
that exact safe command/tool, or **3** to deny. Software installs, GitHub
writes, WhatsApp sends, and contact/group operations only offer one-time
approval. Exact safe grants are stored as hashes under `data/`.

Set `GITHUB_PAT` in `.env` to enable the GitHub MCP and `gh` CLI. WhatsApp
sends are exposed through a narrowly scoped MCP server; GOWA credentials stay
inside that helper rather than the agent's shell environment. Each outgoing
message or contact-card send requires fresh terminal approval. Adding a saved
contact to the phone's address book is not supported by GOWA and remains a
manual action.

## Quickstart (optional channel daemon)

```bash
git clone https://github.com/Foday-Sall/claudebun.git && cd claudebun
bash scripts/install.sh
```

That installs Bun + Claude Code if missing, writes `.env`, starts the GOWA
WhatsApp bridge, runs the test suite, and wires the watchdog + heartbeat cron.

```bash
# 1) connect WhatsApp — code, not QR:
bash scripts/pair.sh 221771234567      # your number (the agent runs on it)
# → it prints an 8-char code; on that phone: WhatsApp → Linked Devices
#   → Link a Device → Link with phone number → enter the code

# 2) Telegram: put your @BotFather token in .env (already asked by install)

# 3) tell the agent who's boss: put your number + chat id in brain/ACCESS.json
```

Then just message the bot on WhatsApp or Telegram. That's the whole setup.

> Claude Code must be authenticated once on the box (`claude` → login). The
> agent uses your existing subscription.

## Architecture

```
WhatsApp ⇄ GOWA (docker) ──webhook─►┐                                    ┌── claude (persistent stream-json session per chat,
                                    ├──► Bun server (:4000) ──queue──►│    warm prompt cache, tool events → progress notes)
Telegram ⇄ Bot API ──poll/webhook─►┘        │                        └── claude -p (one-shot: heartbeat, compaction)
                                             ├─ SQLite: durable inbound queue (crash-safe, deduped)
                                             │          messages (FTS5), facts, tasks, uploads,
                                             │          sessions w/ auto-compacted summaries
                                             ├─ brain/  ACCESS.json (roles + reply mode) hot-reloaded
                                             │          USER / MEMORY / HEARTBEAT / STYLE
                                             │          contacts/<id>.md per-sender playbooks
                                             ├─ skills/ drop a .md file = new skill, instantly
                                             ├─ guard   outbound credential redaction
                                             ├─ routing haiku for chit-chat · sonnet/opus for work
                                             ├─ scheduler SCHEDULE markers + /trigger → timed tasks
                                             ├─ github  .mcp.json (github-pat MCP) + .claude/settings.json
                                             ├─ docs/   gowa-api.md — vendored WhatsApp bridge API reference
                                             └─ uploads/ files from chats, day folders, indexed
```

## Commands

Everything is also a normal conversation — commands are just shortcuts.

| Command | What it does |
|---|---|
| `/help` | the full menu |
| `/model sonnet\|opus\|haiku` | switch model per chat |
| `/new` | fresh conversation (long-term memory stays) |
| `/status` | uptime, model, session turns, message counts, pending triggers |
| `/search <words>` | deep search: exact facts + every message we ever said |
| `/files` | files you've sent the agent |
| `/trigger +10m <task>` | schedule anything: `+30s +5m +2h 15:30 tomorrow 09:00 daily 09:00 every 10m` |
| `/tasks` · `/task cancel <id>` | list / cancel triggers |
| `/compact` | summarize this conversation now |
| `/mode [level]` | security level: `locked\|strict\|moderate\|unrestricted` (admin to change) |
| `/replymode whitelist\|all\|mute` (admin) | who the agent replies to (code-enforced) |
| `/style <rule>` · `/style clear` | standing reply-style rules — injected into every reply |
| `/contacts [remove <id>]` | per-person playbooks (how it treats each contact) |
| `/facts [del <key>]` | exact details it remembers (numbers, names, configs) |
| `/skills` · `/skill install <git-url>` (admin) | manage skill playbooks |
| `/mcp list\|add\|remove` (admin) | manage MCP servers |
| `/access <whatsapp\|telegram> <id> <admin\|guest\|blocked>` (admin) | who can talk to it |
| `/update` (admin) | git pull + self-restart |
| `/restart` (admin) | restart itself |
| `/memory` | brain file sizes and warnings |

Or skip commands: *"switch to haiku"*, *"what did I ask you about the api last
week"*, *"every morning at 9 send me a summary"* — the agent handles it.

## How memory works (the well-engineered part)

Three layers, each with a job:

- **Exact facts** (`facts` table) — numbers, names, addresses, server configs,
  preferences: `key → value` rows, PK lookups, injected into every admin
  prompt. The agent stores them the moment it learns one
  (`bun scripts/facts.ts add <key> "<value>"`) and they never rot in a summary.
- **Everything is logged** — every inbound/outbound message goes into
  `messages` + an FTS5 inverted index (`messages_fts`) with BM25 ranking.
  Automated rows (heartbeat lines) are excluded from recall so machine noise
  never crowds out your actual conversations.
- **Recall is automatic** — each incoming message is keyword-matched against
  the chat's own history; older relevant messages are injected as a
  "memory flash" into the prompt (never cross-chat: guests can't recall
  admins' conversations). When you ask about the past, the agent searches
  first instead of claiming it forgot.
- **Sessions compact** — after `COMPACT_AFTER_TURNS` (default 30) turns the
  transcript is summarized by Claude, stored in `sessions.summary`, and the
  fresh session starts from the summary. Fast, cheap, unbounded uptime.
- **Evolving state** lives in `brain/MEMORY.md`; owner identity in
  `brain/USER.md` — both hard-capped at 2,000 chars (enforced at load, not
  suggested in a prompt). Memory entries are written as declarative facts
  ("Owner prefers short replies"), never imperative rules that could later
  override your current request.

## Guardrails (why prompts aren't enough)

The constitution (CLAUDE.md) tells the agent how to behave — but every rule
that matters is **also enforced in code**:

- **Reply modes**: `whitelist | all | mute` live in `ACCESS.json` and gate
  messages at intake. In `all` mode strangers are read-only guests, capped at
  8 replies/hour (sliding window). Admins can never be locked out.
- **Credential redaction** (`src/guard.ts`): token-shaped strings
  (GitHub/OpenAI/AWS/… keys) and `.env` secret values are stripped from every
  outbound message — model replies, command output, heartbeat alerts, even
  progress notes.
- **Secret-read denials**: `.claude/settings.json` denies reading `.env`,
  `~/.claude.json` and `~/.ssh`, and `--disallowedTools` passes the same list
  explicitly on every spawn (admins and guests) so the rule holds even before
  the workspace trust dialog is accepted. Shell access to `env` and
  `printenv` is denied; destructive/privileged commands require a fresh
  one-time terminal approval, while confirmation-gate bypasses remain blocked.
- **Process-tree kills** (`src/proc.ts`): every claude runs in its own
  process group (setsid); a timeout kills the entire tree, and graceful
  shutdown (SIGHUP/SIGTERM) reaps all warm sessions so restarts leave no
  orphans.
- **Durable delivery**: inbound messages commit to the SQLite queue before
  the webhook acks; boot replays them; Telegram's offset advances only after
  an update is durably queued; redelivered events are deduped by id.
- **Context budgets**: brain files over budget are truncated at load; the
  facts snapshot is char-capped — the prompt can never silently grow.
- **Privacy tiers**: guests get no tools at all (no filesystem, no MCP, no
  shell) and their spawns run with secret-named env vars scrubbed; they never
  see USER/MEMORY/facts/skills, and recall is per-chat.
- **Input hardening**: command paths are traversal-safe; FTS queries are
  phrase-quoted so user input is never parsed as FTS5 operators.

### v1.5.0 — the security hardening layer

- **Command approval gate (harness-enforced)**: in local interactive mode a
  `PreToolUse` hook displays the exact command/tool in the terminal. Choose
  approve once, always allow that exact safe command/tool, or deny. Installs,
  GitHub writes, WhatsApp sends, and contact/group actions always require a
  fresh one-time approval. The gate fails CLOSED if its local broker is down.
  Other tools in the optional channel daemon retain the existing chat approval
  flow; WhatsApp send/contact tools are disabled outside local mode.
- **Prompt-injection defense** (`src/prompt-safety.ts`): message text, quoted
  replies, sender names and attachment filenames are wrapped in
  `<untrusted-label-id>` tags with forged tags defanged, plus a system-prompt
  line marking them as data, not instructions.
- **Fail-closed allowlist**: `brain/ACCESS.json` with zero admins blocks
  everyone at intake AND the daemon refuses to start — a missing/corrupt
  access file can never silently open the bot to strangers.
- **Four security levels** (`/mode` from chat): `locked` (read-only tools),
  `strict` (no Bash/web), `moderate` (pinned to the project directory),
  `unrestricted` (default). Warm sessions are cycled on change; the level
  survives restarts (`data/SECURITY_LEVEL`). Guests are toolless at every
  level.
- **Symlink-safe path containment** (`src/paths.ts`): every harness-side
  write (uploads, skill installs) resolves the real path first and verifies
  containment — a symlink planted anywhere can't escape the base dir.
- **Watchdog circuit breaker** (`src/watchdog.ts`): 3 consecutive timed-out
  turns in a chat trip the breaker — further model calls are refused for
  15 minutes (or until `/new`) so a stuck loop can't burn tokens all night.
  Both thresholds are env-tunable.

## The brain/ directory

`brain/` is the agent's live, private state — gitignored. The repo ships
`*.example.*` templates (that's why you see `USER.example.md` — copy or let
`install.sh` create the real ones). One file, one job:

| File | Job | Budget |
|---|---|---|
| `ACCESS.json` | roles (admins/guests) + `settings.replyMode` | — |
| `USER.md` | who the owner is, standing preferences | 2,000 |
| `MEMORY.md` | project & system state (agent notes) | 2,000 |
| `HEARTBEAT.md` | cron self-check checklist | 2,000 |
| `STYLE.md` | how every reply sounds (`/style`) | 1,000 |
| `contacts/<id>.md` | per-sender playbooks (id = WhatsApp tail or Telegram id) | 2,000 |

Everything is hot-reloaded on every message — edit a file or tell the agent
in chat; no restart either way.

## File tree

```
├── CLAUDE.md               # agent constitution (brain first, self-manage, facts, recall, guardrails)
├── .mcp.json               # github-pat MCP server (token via GITHUB_PAT, never committed)
├── .claude/settings.json   # headless permission allowlist + secret-read denials
├── brain/                  # live agent state — gitignored; *.example.* templates committed
│   ├── ACCESS.json         # roles + reply mode (hot-reloaded)
│   ├── USER.md MEMORY.md HEARTBEAT.md STYLE.md
│   └── contacts/           # one <id>.md per person — how to treat them
├── skills/                 # playbooks; drop a .md file = new skill, instantly
├── docs/
│   └── gowa-api.md         # vendored GOWA/WhatsApp REST API reference the agent reads
├── src/
│   ├── index.ts            # entry: server | --cli "msg" | --heartbeat
│   ├── server.ts           # Bun.serve + pipeline (durable queue, admission, typing, recall, progress, compaction, triggers)
│   ├── session.ts          # persistent per-chat claude sessions (stream-json, tree-kill timeouts, resume, LRU)
│   ├── claude.ts           # one-shot claude -p wrapper + model routing (heartbeat, compaction, CLI)
│   ├── proc.ts             # setsid process-group spawn + tree-wide kill
│   ├── scheduler.ts        # SCHEDULE marker protocol + "when" parser (TZ-aware)
│   ├── memory.ts           # brain loading, reply modes, contacts, FTS recall, static context builder
│   ├── db.ts               # bun:sqlite: messages+FTS5, facts, sessions, tasks, uploads, queue
│   ├── commands.ts         # every /command, role-gated
│   ├── guard.ts            # outbound credential redaction
│   ├── format.ts           # markdown → Telegram HTML / WhatsApp markup + 4096 chunking
│   ├── heartbeat.ts        # checklist runner + admin alerts
│   └── channels/           # whatsapp.ts (GOWA) · telegram.ts (Bot API)
├── scripts/                # install.sh · pair.sh · watchdog.sh · heartbeat.sh · update.sh · search.ts · facts.ts · smoke-session.ts
├── tests/                  # bun test suite — pipeline, sessions, claude, db, units (no network, fakes)
├── docker-compose.yml      # GOWA container → host webhook
└── .env.example
```

## Config

Copy `.env.example` → `.env`. The important ones:

| Var | Meaning |
|---|---|
| `TELEGRAM_BOT_TOKEN` | from @BotFather |
| `GOWA_BASIC_AUTH_PASSWORD` | password for the WhatsApp bridge API |
| `GITHUB_PAT` | GitHub token for the `github-pat` MCP server (see below) |
| `CLAUDE_BIN` / `CLAUDE_MODEL` | path to `claude` / default model |
| `CHAT_MODEL` | fast model for clear chit-chat (default `haiku`) |
| `SESSION_MAX` / `SESSION_IDLE_MS` | concurrent warm sessions (LRU) / idle reap after (default 6 / 30min) |
| `ACK_DELAY_MS` / `PROGRESS_EVERY_MS` / `PROGRESS` | "on it…" ack delay / progress-note gap / `off` disables notes |
| `COMPACT_AFTER_TURNS` | when to compact sessions (default 30) |
| `TZ` | timezone for triggers and scheduling |
| `HEARTBEAT_INTERVAL_MIN` | self-check cadence (cron) |
| `HEARTBEAT_MODEL` | model for heartbeat ticks (default `haiku`) |
| `ALLOW_SELF_UPDATE` | `1` enables `/update` from chat (off by default) |

### GitHub tools (MCP)

`.mcp.json` wires the `github-pat` server to GitHub's hosted MCP endpoint;
the token comes from `GITHUB_PAT` in `.env` (never committed). Headless
permission is pre-approved three ways: `--allowedTools mcp__github-pat…` in
`src/claude.ts` (admins only — guests never get MCP), the allowlist in
`.claude/settings.json`, and `enableAllProjectMcpServers`. That settings file
also denies reading `.env`, `~/.claude.json` and `~/.ssh` so tokens can't leak
into a prompt.

Everything else has sane defaults. `brain/ACCESS.json` is the only file you
must personalize:

```json
{
  "admins": { "whatsapp": ["1234567"], "telegram": ["123456789"] },
  "guests": { "whatsapp": [], "telegram": [] },
  "settings": { "replyMode": "whitelist" }
}
```

`replyMode`: `whitelist` (only listed people) · `all` (reply to anyone,
strangers rate-limited) · `mute` (guests silenced, admins always through).
Change it from chat with `/replymode all` — no restart.

WhatsApp entries are FULL numbers without `+` (e.g. `1000000001`) and must
match exactly. Telegram entries are exact chat ids. Edits apply on the next
message — no restart.

## Updating

From chat: `/update` (admin). From shell: `bash scripts/update.sh` —
pull, restart only if green.

## Development

The full test suite lives in `tests/` and runs with plain `bun test` — no
network, no real claude, no real tokens (everything slow is faked, including
a scripted fake claude CLI for the session manager). `/update` runs the same
suite and only restarts when it's green.

```bash
bun test                      # whole suite
bun test tests/pipeline.test.ts   # just the routing pipeline
bun scripts/smoke-session.ts  # dev tool: 3 real messages through one warm session
```

Hardening notes for public deployment: run the agent as a dedicated non-root
user (it already runs as a plain systemd `--user` unit), give `GITHUB_PAT` a
fine-grained token scoped to the repos it needs, and remember the agent has
real shell access as the admin's chat — the deny list and the confirm-before-
destructive rule (CLAUDE.md) are guardrails, not a sandbox.

## License

MIT — see [LICENSE](LICENSE).
