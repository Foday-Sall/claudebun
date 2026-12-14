# vps

> Check or fix the server this agent runs on. Use when asked about the VPS, server health, disk, a stuck service, logs, or a deploy.

1. Facts first, one command: `uptime; df -h /; free -h; systemctl --failed --no-legend`.
2. Logs: `journalctl -u <service> -n 80 --no-pager` or the tail of `data/server.log`. Read the tail only.
3. Restarting a service, deleting files or changing config: state exactly what you will run and wait for "yes".
4. Never print `.env`, tokens or keys. Reply with one short line: what was wrong, what you did, what is next.
