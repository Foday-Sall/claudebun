# Heartbeat checklist

Run these checks (Bash + curl are allowed). Answer ONE line: "OK: summary" or
"ALERT: issue — action taken". Alerts are pushed to every admin chat.

1. `curl -s http://127.0.0.1:4000/health` — must return ok:true.
2. GOWA WhatsApp device connected:
   `curl -s -u "$GOWA_BASIC_AUTH_USER:$GOWA_BASIC_AUTH_PASSWORD" -H "X-Device-Id: $GOWA_DEVICE_ID" http://127.0.0.1:3011/devices/$GOWA_DEVICE_ID/status`
   — is_connected and is_logged_in must be true.
3. Disk usage `df -h /` — ALERT if above 85%.
4. tmux session `claude-chat` exists (`tmux has-session -t claude-chat`).
5. Scan the last 50 lines of data/server.log for repeated errors.
6. Memory hygiene: if brain/MEMORY.md grew past 1900 chars, trim it (keep under 2000).
