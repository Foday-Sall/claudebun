# Docker Sandboxes — Hardware-Isolated AI Agent Deployment

**Run claudebun in a hardware-level isolated microVM** so the agent can never:
- **Escape to your host** (own Linux kernel per agent)
- **Read/steal credentials** (zero-leak proxy keeps API keys on host)
- **Write outside the project** (strict file boundary enforcement)
- **Access host Docker socket or SSH keys** (blocked by default)
- **Be compromised by malicious npm packages** (isolated package registry)

This is the **enterprise-grade deployment** when you need guarantees.

## Why Docker Sandboxes (not plain Docker)?

| Feature | Plain Docker | Docker Sandboxes |
|---|---|---|
| **Kernel isolation** | Shared host kernel → escape possible | Own microVM kernel → kernel escape impossible |
| **Credential proxy** | None, agent reads env vars | Zero-leak proxy, agent sees `${PLACEHOLDER}` |
| **Network isolation** | None by default | Whitelist-only, all else blocked |
| **Docker escape** | Possible if socket mounted | Private Docker engine inside sandbox |
| **Performance** | Minimal overhead | ~10-20ms overhead per execution |

## Install Docker Sandboxes CLI (`sbx`)

```bash
# Linux (VPS)
curl -fsSL https://get.docker.com | sudo SBX=1 sh

# macOS
brew trust docker/tap && brew install docker/tap/sbx

# Windows
winget install Docker.sbx
```

Then verify:
```bash
sbx --version
# Docker Sandboxes 1.x.x
```

## Run claudebun in a sandbox

```bash
cd ~/claudebun

# Option 1: Run with default policy (.sbx/policy.yml)
sbx run claude

# Option 2: Custom policy
sbx run claude --policy .sbx/policy.yml

# Option 3: Interactive shell (for testing)
sbx run shell
```

## Network policy (what domains the agent can reach)

**Default**: DENY ALL — agent can only reach domains you explicitly allow.

Allowed domains (defined in `.sbx/policy.yml`):
- `api.telegram.org` — send/receive Telegram messages
- `api.anthropic.com` — call Claude API
- `api.github.com`, `github.com`, `raw.githubusercontent.com` — GitHub skills
- `registry.npmjs.org`, `registry.yarnpkg.com` — npm package installation

**To allow more domains**:
```bash
sbx policy allow network your-api.example.com
```

**To block a domain** (temporary):
```bash
sbx policy deny network bad-domain.com
```

## File isolation

Agent can:
- ✅ Read/write inside `/app` (claudebun project folder)
- ✅ Create files, install skills, modify config
- ❌ Read/write outside project
- ❌ Access `/root`, `/home`, `/etc/shadow`, `/proc`, `/sys`

This is enforced by the kernel — no way around it.

## Credential handling (zero-leak proxy)

Your `.env` contains secrets:
```bash
TELEGRAM_BOT_TOKEN=sk-...
GITHUB_PAT=ghp_...
ANTHROPIC_API_KEY=sk-ant-...
```

Inside the sandbox, the agent **never sees the real values**. Instead:
1. Host runs Claude inside sandbox with placeholder env:
   ```
   TELEGRAM_BOT_TOKEN=${PLACEHOLDER}
   GITHUB_PAT=${PLACEHOLDER}
   ANTHROPIC_API_KEY=${PLACEHOLDER}
   ```

2. When agent makes outbound requests (to Telegram API, GitHub, Anthropic), the host-side proxy:
   - Intercepts the request
   - Injects the **real** credential
   - Sends it to the API

3. Agent response comes back without exposing the secret

**Result**: Even if malicious code runs in the agent, it can't read or leak credentials.

## Deployment workflow

### Local development (macOS/Linux laptop)
```bash
cd ~/claudebun
sbx run claude

# Test: send a message to your Telegram bot
# It runs in a sandbox on your laptop
```

### Production VPS
```bash
# SSH to VPS
ssh user@your-vps.com

# Clone & setup
git clone https://github.com/Foday-Sall/claudebun.git
cd claudebun
bash scripts/install.sh

# Install sbx
curl -fsSL https://get.docker.com | sudo SBX=1 sh

# Run with docker-compose (or just: sbx run claude)
docker-compose up -d
```

### Systemd service (auto-restart on boot)
```bash
# Create /etc/systemd/user/claudebun.service
[Unit]
Description=claudebun AI agent (Docker Sandboxes)
After=network.target

[Service]
Type=simple
WorkingDirectory=/home/user/claudebun
ExecStart=sbx run claude
Restart=always
RestartSec=10

[Install]
WantedBy=default.target

# Enable & start
systemctl --user enable claudebun
systemctl --user start claudebun
```

## Monitoring & logs

```bash
# See active sandboxes
sbx list

# Show logs from a sandbox
sbx logs <sandbox-id>

# Kill a sandbox
sbx kill <sandbox-id>

# Check sandbox stats (CPU, memory, network)
sbx stats <sandbox-id>
```

## Security checklist

- ✅ Sandbox policy in `.sbx/policy.yml` (committed to repo)
- ✅ Credentials in `.env` (gitignored, never in sandbox)
- ✅ Network whitelist (Telegram, GitHub, npm only by default)
- ✅ File boundaries (project folder only)
- ✅ Run as non-root user (systemd `--user` unit)
- ✅ Timeout set (default 1 hour per execution)
- ✅ Resource limits (CPU 80%, RAM 2GB)
- ✅ No Docker socket mounted (agent can't touch host Docker)

## Troubleshooting

**Sandbox fails to start**: `sbx run claude --verbose` for debug logs

**Agent can't reach Telegram API**: Add domain to `.sbx/policy.yml`
```bash
sbx policy allow network api.telegram.org
```

**Agent runs out of memory**: Increase `resources.memory_mb` in `.sbx/policy.yml`

**Slow performance**: Normal — microVM + proxy adds ~10-20ms per request

## References

- [Docker Sandboxes docs](https://docs.docker.com/ai/sandboxes/)
- [Security & isolation architecture](https://www.docker.com/blog/why-ai-agents-need-isolation/)
- [sbx CLI reference](https://docs.docker.com/ai/sandboxes/agents/)
