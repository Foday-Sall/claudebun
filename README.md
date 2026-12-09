<div align="center">

# 🤖 claudebun

**Your own Claude Code agent on WhatsApp & Telegram — deploy once, then just text it.**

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
| 💬 **Two channels, one brain** | WhatsApp (via GOWA) + Telegram, same agent, same memory |
| 🔑 **No-QR WhatsApp pairing** | `bash scripts/pair.sh <number>` → get a code → type it into WhatsApp. Done |
| 🧠 **It remembers everything** | Every message ever sent/received is in SQLite with a full-text (FTS5) index, plus an exact **facts** table (numbers, names, configs). Ask "what did we say about X last month" — it searches and answers |
| 👥 **Per-contact playbooks** | Tell it "when my mom texts, keep it short and formal" — it writes `brain/contacts/<number>.md`, loaded automatically for that sender only |
| 🎛 **Reply modes** | `/replymode all` → replies to anyone (strangers rate-limited) · `mute` → guests silenced · `whitelist` (default). **Enforced in code, not by prompt** |
| 🛡 **Hard guardrails** | Outbound credential redaction (tokens/keys never reach a chat), brain-file budgets hard-enforced at load, guests never see MEMORY/facts, path-traversal-safe commands |
| ⚡ **Triggers** | Say *"in 5 minutes check the deploy"* or `/trigger daily 09:00 report`. It schedules itself and messages you when done |
| 🗜 **Sessions never bloat** | Conversations auto-compact into summaries after ~30 turns — context stays small, continuity stays |
| 📎 **Files** | Send photos/docs/voice from either app — saved, indexed, remembered, and readable by the agent |
| 🛠 **Self-managing** | Installs its own skills (`/skill install <repo>`), MCP servers (`/mcp add`), updates itself (`/update`), restarts itself (`/restart`) |
| 🐙 **GitHub tools built in** | `github-pat` MCP server pre-wired (`.mcp.json`) — search code, issues, PRs from chat. Admins only, allowed headless, guests never get MCP |
| 📚 **Knows its own stack** | Full GOWA (WhatsApp bridge) API reference vendored at `docs/gowa-api.md` — the agent reads it before touching the gateway |
| 🔐 **Access control** | `brain/ACCESS.json` — admins get full tool access, guests get read-only chat. Hot-reloaded, no restart |
| 🩺 **Heartbeat** | Cron self-checks (health, WhatsApp link, disk, logs) with alerts pushed to your chats |
| 🪶 **Zero dependencies** | 100% TypeScript on Bun + Bash. No npm install, no build step, no node_modules — ever |

## Quickstart (any VPS)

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
WhatsApp ⇄ GOWA (docker) ──webhook──►┐
                                      ├──► Bun server (:4000) ──► claude -p (resumed session)
Telegram ⇄ Bot API ──poll/webhook───►┘        │
                                              ├─ brain/    ACCESS.json (roles + reply mode) hot-reloaded
                                              │            USER / MEMORY / HEARTBEAT / STYLE
                                              │            contacts/<id>.md per-sender playbooks
                                              ├─ skills/   drop a .md file = new skill, instantly
                                              ├─ guard     outbound credential redaction
                                              ├─ scheduler SCHEDULE markers + /trigger → timed tasks
                                              ├─ github    .mcp.json (github-pat MCP) + .claude/settings.json allowlist
                                              ├─ docs/     gowa-api.md — vendored WhatsApp bridge API reference
                                              ├─ data/     SQLite: messages (FTS5), facts, tasks,
                                              │            uploads, sessions w/ auto-compacted summaries
                                              └─ uploads/  files from chats, day folders, indexed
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
  outbound message — model replies, command output, heartbeat alerts.
- **Context budgets**: brain files over budget are truncated at load; the
  facts snapshot is char-capped — the prompt can never silently grow.
- **Privacy tiers**: guests get USER.md + STYLE.md + skills, never MEMORY.md
  or the facts table; recall is per-chat.
- **Input hardening**: command paths are traversal-safe; FTS queries are
  phrase-quoted so user input is never parsed as FTS5 operators.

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
│   ├── server.ts           # Bun.serve + pipeline (admission gate, queue, typing, recall, compaction, triggers)
│   ├── scheduler.ts        # SCHEDULE marker protocol + "when" parser (TZ-aware)
│   ├── claude.ts           # claude -p wrapper (admins: Read,Edit,Write,Bash + github-pat MCP; guests: read-only)
│   ├── memory.ts           # brain loading, reply modes, contacts, FTS recall, context builder
│   ├── db.ts               # bun:sqlite: messages+FTS5, facts, sessions, tasks, uploads
│   ├── commands.ts         # every /command, role-gated
│   ├── guard.ts            # outbound credential redaction
│   ├── format.ts           # markdown → Telegram HTML / WhatsApp markup + 4096 chunking
│   ├── heartbeat.ts        # checklist runner + admin alerts
│   └── channels/           # whatsapp.ts (GOWA) · telegram.ts (Bot API)
├── scripts/                # install.sh · pair.sh · watchdog.sh · heartbeat.sh · update.sh · search.ts · facts.ts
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
| `COMPACT_AFTER_TURNS` | when to compact sessions (default 30) |
| `TZ` | timezone for triggers and scheduling |
| `HEARTBEAT_INTERVAL_MIN` | self-check cadence (cron) |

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
  "admins": { "whatsapp": ["3552116"], "telegram": ["8951871808"] },
  "guests": { "whatsapp": [], "telegram": [] },
  "settings": { "replyMode": "whitelist" }
}
```

`replyMode`: `whitelist` (only listed people) · `all` (reply to anyone,
strangers rate-limited) · `mute` (guests silenced, admins always through).
Change it from chat with `/replymode all` — no restart.

WhatsApp entries match the tail of the number, so any country prefix works.
Edits apply on the next message — no restart.

## Updating

From chat: `/update` (admin). From shell: `bash scripts/update.sh` —
pull, restart only if green.

## Development

A full `bun test` suite (78 tests: admission gate, reply modes, contacts,
facts, guardrails, recall, full webhook routing with fakes — no network, no
Claude) is kept **out of the repo by design** to keep it lean; drop it in
`tests/` locally if you want the same harness.

## License

MIT — see [LICENSE](LICENSE).
