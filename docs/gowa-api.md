# GOWA API reference (WhatsApp bridge)

Curated reference for the WhatsApp REST API this agent runs on:
[go-whatsapp-web-multidevice](https://github.com/aldinokemal/go-whatsapp-web-multidevice)
("GOWA"). Written from the upstream OpenAPI spec (v9.8.0) and
[webhook payload docs](https://github.com/aldinokemal/go-whatsapp-web-multidevice/blob/main/docs/webhook-payload.md).
Read this before calling the gateway yourself — the full spec lives upstream at
`docs/openapi.yaml`.

In this project GOWA runs in Docker (`docker-compose.yml`), bound to
`127.0.0.1:3011`, and pushes inbound messages to our `POST /webhook/whatsapp`
route. The typed wrapper for the calls below is `gowa()` in
`src/channels/whatsapp.ts` — prefer importing it over raw `fetch`.

## Auth (every request)

| Header | Value |
|---|---|
| `Authorization` | `Basic base64(GOWA_BASIC_AUTH_USER:GOWA_BASIC_AUTH_PASSWORD)` |
| `X-Device-Id` | `GOWA_DEVICE_ID` (default `claude`) — required on device-scoped calls |

`GET /health` is public; everything else needs both headers.

Phone format: full JID with country code, e.g. `221771234567@s.whatsapp.net`.
Groups use `…@g.us`, the own status broadcast is `status@broadcast`.

## Connection & lifecycle

| Method | Path | Purpose |
|---|---|---|
| GET | `/health` | liveness probe (plain text `OK`) |
| GET | `/app/status` | `{results: {is_connected, is_logged_in, device_id, jid}}` |
| GET | `/app/login` | start QR pairing (returns QR image link) |
| GET | `/app/login-with-code?phone=<cc><number>` | **pairing-code login** — returns a code to type into WhatsApp (Linked Devices → Link with phone number) |
| GET | `/app/reconnect` | reconnect to WhatsApp servers |
| GET | `/app/logout` | log the active device out (slot is kept) |
| GET | `/app/metrics` | process/container memory, CPU, devices, storages |
| GET | `/app/info` | server version, max upload sizes, feature flags |

`scripts/pair.sh <number>` wraps the pairing-code flow for this project.

## Devices (multi-device slots)

| Method | Path | Purpose |
|---|---|---|
| GET / POST | `/devices` | list all slots / add one (`{device_id?, webhook_url?, webhook_secret?, webhook_events?}`) |
| GET / DELETE | `/devices/{device_id}` | info / remove slot (logs out + wipes session) |
| GET | `/devices/{device_id}/login` | QR login for that slot |
| POST | `/devices/{device_id}/login/code?phone=<number>` | pairing-code login for that slot |
| POST | `/devices/{device_id}/logout` · `/reconnect` | per-slot logout / reconnect |
| GET | `/devices/{device_id}/status` | same shape as `/app/status` |
| GET / PATCH | `/devices/{device_id}/webhook` | per-device webhook `{webhook_url, webhook_secret, webhook_events, webhook_insecure_skip_verify}` (overrides the global webhook; empty url = clear) |

## Sending

All sends share the response envelope `{code, message, results: {message_id}}`.
JSON bodies take `Content-Type: application/json`; image/audio/video/sticker
are `multipart/form-data` (or pass a `*_url` field and let GOWA fetch it).

| Endpoint | Key body fields |
|---|---|
| `POST /send/message` | `phone`, `message`, `reply_message_id?`, `mentions?` (array; `"@everyone"` in groups), `is_forwarded?`, `duration?` (disappearing: 86400/604800/7776000 s) |
| `POST /send/image` | `phone`, `caption?`, `image` (file) or `image_url`, `compress?`, `hd?`, `view_once?`, `reply_message_id?`, `mentions?` |
| `POST /send/video` | `phone`, `caption?`, `video` or `video_url`, `view_once?`, `reply_message_id?` |
| `POST /send/audio` | `phone`, `audio` or `audio_url`, `ptt?` (voice note; needs ffmpeg in the container) |
| `POST /send/file` | `phone`, `caption?`, `file` or `file_url` (any document) |
| `POST /send/sticker` | `phone`, `sticker` or `sticker_url` (jpg/png/webp/gif; GIF → animated via ffmpeg+webpmux) |
| `POST /send/contact` | `phone`, `contact_name`, `contact_phone` |
| `POST /send/link` | `phone`, `link`, `caption?` (preview card) |
| `POST /send/location` | `phone`, `latitude`, `longitude` |
| `POST /send/poll` | `phone`, `question`, `options[]` |
| `POST /send/chat-presence` | `phone`, `action: "start"\|"stop"` — the typing indicator |
| `POST /send/presence` | global presence (`available`, `unavailable`, …) |
| GET/POST/PATCH | `/send/schedules…` — delayed/recurring sends (server-side, if `scheduled_sends` is enabled — check `/app/info`) |

## Messages

| Method | Path | Purpose |
|---|---|---|
| POST | `/message/{message_id}/read` | blue ticks — body `{phone}` |
| POST | `/message/{message_id}/played` | mark media as played — body `{phone}` |
| GET | `/message/{message_id}/download?phone=<jid>` | re-download media → `{results: {file_url, file_path, media_type, file_size}}` |
| POST | `/message/{message_id}/revoke` | unsend/delete for everyone |
| POST | `/message/{message_id}/reaction` | react — body `{emoji}` |
| POST | `/message/{message_id}/update` | edit a sent message (body: new text) |
| POST | `/message/{message_id}/forward` | forward — body `{phone}` (target chat) |
| POST | `/message/{message_id}/star` · `/unstar` · `/pin` · `/unpin` | per-chat flags |

Media files are **cleaned shortly after serving** — always trigger a fresh
`/download` instead of trusting a stale `file_path` (that is what
`saveWhatsAppMedia()` does).

## Chats & history

| Method | Path | Purpose |
|---|---|---|
| GET | `/chats?limit&offset&search&has_media&archived` | conversation list (limit ≤ 100) |
| GET | `/chat/{chat_jid}/messages?limit&offset&start_time&end_time&media_only&is_from_me&search` | messages in one chat (percent-encode the JID) |
| GET | `/chat/{chat_jid}/history` | full sync history |
| POST | `/chat/{chat_jid}/read` · `/archive` · `/pin` · `/disappearing` | chat-level flags |

## User & groups

| Method | Path | Purpose |
|---|---|---|
| GET | `/user/info?phone=<jid>` | name, about, status of a contact |
| GET | `/user/avatar?phone=<jid>` | profile picture |
| GET | `/user/my/contacts` · `/user/my/groups` · `/user/my/contacts/detailed` | own address book |
| POST | `/user/block` · `/user/unblock` | body `{phone}` |
| POST | `/user/presence/subscribe` | body `{phone}` — online/offline updates |
| GET | `/group/info?group_id=<g.us jid>` | group metadata |
| POST | `/group` | create group (`{title, participants[]}`) |
| POST | `/group/participants` | add participants |
| POST | `/group/join-with-link` · `/group/leave` · `/group/invite-link` | group lifecycle |

## Webhook (inbound events)

Global config (used by this project's `docker-compose.yml` CLI flags):

- `--webhook <url>` / `WHATSAPP_WEBHOOK` — target URL (ours includes `?token=WEBHOOK_TOKEN`)
- `--webhook-events <list>` — e.g. `message,message.reaction,message.edited`
- `--webhook-secret <secret>` / `WHATSAPP_WEBHOOK_SECRET` — signs payloads with
  HMAC-SHA256 in the `X-Hub-Signature-256: sha256=<hex>` header
- `--webhook-ignore-jids` — drop events by JID

Per-device override: `PATCH /devices/{id}/webhook`.

Payload for an inbound message:

```json
{
  "event": "message",
  "device_id": "claude",
  "payload": {
    "id": "3EB0C127D7BACC83D6A1",
    "chat_id": "221771234567@s.whatsapp.net",
    "from": "221771234567@s.whatsapp.net",
    "from_lid": "251556368777322@lid",
    "sender_display_name": "Saved Contact",
    "from_name": "John Doe",
    "timestamp": "2026-10-15T10:30:00Z",
    "is_from_me": false,
    "body": "Hello, how are you?"
  }
}
```

Group messages: `chat_id` ends with `@g.us` and `payload.mentions` /
`mentions_lid` arrays list mentioned JIDs. Other event types this project
forwards: `message.reaction`, `message.edited`.

## Recipes (curl)

```bash
B="http://127.0.0.1:3011"; A="Authorization: Basic $(printf 'admin:SECRET' | base64)"; D="X-Device-Id: claude"

# send text
curl -sS -X POST "$B/send/message" -H "$A" -H "$D" -H 'Content-Type: application/json' \
  -d '{"phone":"221771234567@s.whatsapp.net","message":"hi from the agent"}'

# send image from URL
curl -sS -X POST "$B/send/image" -H "$A" -H "$D" \
  -F phone=221771234567@s.whatsapp.net -F caption=look \
  -F image_url=https://example.com/cat.jpg

# blue ticks + typing
curl -sS -X POST "$B/message/3EB0ABC123/read" -H "$A" -H "$D" -H 'Content-Type: application/json' \
  -d '{"phone":"221771234567@s.whatsapp.net"}'
curl -sS -X POST "$B/send/chat-presence" -H "$A" -H "$D" -H 'Content-Type: application/json' \
  -d '{"phone":"221771234567@s.whatsapp.net","action":"start"}'

# connection status / reconnect / pairing code
curl -sS "$B/app/status" -H "$A" -H "$D"
curl -sS "$B/app/reconnect" -H "$A" -H "$D"
curl -sS "$B/app/login-with-code?phone=221771234567" -H "$A" -H "$D"
```

Gotchas: pairing codes are short-lived (use them within a minute or two);
`ptt: true` and GIF→sticker transcoding need ffmpeg in the image; expired
media must be re-fetched via `/message/{id}/download`; `phone` values must be
full JIDs on message endpoints but bare numbers work on pairing endpoints.
