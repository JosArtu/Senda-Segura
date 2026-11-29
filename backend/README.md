# Senda Segura backend

[Project README](../README.md) · [Architecture](../docs/architecture.md) · [Testing](../docs/testing.md)

Node.js service that receives emergency alerts (Internet, LoRa through The Things Network, and SMS), stores incidents, and serves the ranger dashboard API, visitor content, and offline map packages.

**Status:** implemented and covered by automated tests. The mobile app is **not connected to it yet**. It still keeps alerts in memory as pending. Beacon firmware, a real SMS provider, the dashboard UI, and field/radio measurements remain separate deliverables.

## Stack

- Node.js 22.13+ (ES modules) and Express 5.
- SQLite through the built-in `node:sqlite` module (no native add-ons). Schema migrations run automatically at startup.
- Tests: `node:test`, with the real HTTP server on an ephemeral port and an in-memory database.

## Running

```sh
cd backend
npm install
cp .env.example .env   # then fill in ADMIN_USERNAME / ADMIN_PASSWORD and integration secrets
npm start              # or: npm run dev (restarts on changes)
npm test
```

With `ADMIN_USERNAME` and `ADMIN_PASSWORD` set, the first start creates an administrator, but only if the database has no staff accounts. To add more accounts without putting the password on the command line:

```sh
STAFF_PASSWORD='a-long-password' npm run create-admin -- ranger.name "Display name" ranger
```

All settings are documented in [`.env.example`](.env.example). Secrets have no defaults. Integrations without secrets respond `503` instead of accepting unauthenticated traffic.

## Code layout

```text
server.js            Process entry: config, database, bootstrap admin, retention timer, shutdown
scripts/             create-admin.js
src/app.js           Express app factory (dependency injection for tests)
src/config.js        Environment parsing and validation
src/db.js            SQLite connection and migrations
src/catalog.js       Categories, states, transitions, and content mirrored from the app fixtures
src/http/            Errors, validation, auth guards, security headers, CORS, rate limiting, logging
src/routes/          public, visitor, auth, staff (dashboard), admin, gateways (TTN, SMS)
src/services/        incidents, auth, passwords, audit, events (SSE bus), trail events, beacons,
                     LoRa payload codec, SMS parser, TTN client, offline maps, retention
test/                API and unit tests
```

## Delivery and incident semantics

- **Alert ID.** The phone generates a UUID when the visitor confirms the SOS and reuses it for every retry and channel. The backend deduplicates on it (C12). A repeated receipt adds a row to `incident_receipts` but never a second incident. Data that an earlier, smaller payload could not carry (for example, the name is absent from LoRa) is filled in later. Values already received are never overwritten.
- **`confirmado`** in API responses means **the backend persisted the alert**. It does not mean a ranger has seen or attended it. The incident status is reported separately.
- **Incident states:** `recibida → en_atencion → cerrada`, plus `recibida → cerrada` for false alarms (a note is required). `cerrada` is terminal. Every change is timestamped in `incident_history` with the staff member, and audited.
- **No fabricated location.** An alert without a GPS fix sends `location: null`. Coordinates are range-checked (C07). Positions outside the configured service area are accepted but flagged `outsideServiceArea`.

## API

All responses are JSON. Errors use `{ "error": { "code", "message", "details?" } }`, with messages in Spanish. Staff endpoints require `Authorization: Bearer <token>`.

### Public and visitor app

| Method | Path                                         | Notes                                                                                                           |
| ------ | -------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| GET    | `/api/health`                                | Service status and which integrations are configured.                                                           |
| GET    | `/api/content`                               | Offline bundle: trails, safety tips, categories, published trail events.                                        |
| GET    | `/api/trails`, `/api/trails/:id`             | Illustrative routes (flagged by `notice` until validated).                                                      |
| GET    | `/api/safety-tips`                           | Recommendations.                                                                                                |
| GET    | `/api/emergency-categories`                  | `injury`, `lost`, `other`.                                                                                      |
| GET    | `/api/trail-event-categories`                | Trail-event types.                                                                                              |
| POST   | `/api/alerts`                                | Submit an SOS. `201` new, `200` retry (`duplicate: true`), `409` same ID with another category.                 |
| GET    | `/api/alerts/:id`                            | Delivery view for the phone: `delivery`, `channels`, `incidentStatus`. No personal data.                        |
| POST   | `/api/trail-events`                          | Visitor report (client UUID, idempotent). Stays `pendiente` until a ranger publishes it.                        |
| GET    | `/api/trail-events`, `/api/trail-events/:id` | Published notices only.                                                                                         |
| GET    | `/api/offline-maps/:region/package`          | Manifest: version, size, SHA-256, download path. `404` if the package is missing or incomplete (never "ready"). |
| GET    | `/api/offline-maps/:region/package/download` | Package file with `ETag` (`If-None-Match` → `304`).                                                             |

Alert body:

```json
{
  "id": "1b4e28ba-2fa1-4d3b-9c2e-0a1b2c3d4e5f",
  "category": "injury",
  "createdAt": "2026-11-20T14:59:00.000Z",
  "location": { "latitude": 20.6512, "longitude": -103.5436, "accuracyMeters": 8 },
  "profile": { "name": "Nombre", "phone": "3300000000" },
  "note": "optional, ≤ 280 characters"
}
```

`createdAt` may be up to 7 days old (queued alerts) and at most 5 minutes in the future. `profile` and `note` are optional. `phone` is 10–15 digits with an optional `+`; spaces, dashes, and parentheses are removed.

Trail-event body: `{ id, category, customTitle?, description, point: { x, y, label }, createdAt? }`. `x`/`y` use the app's 360 × 285 map coordinates. `customTitle` and `description` are required for `other`.

Map packages are read from `MAPS_DIR/<region>/manifest.json`, for example `{ "version": "2026.11.1", "file": "la-primavera.pmtiles", "format": "pmtiles", "publishedAt": "…" }`, next to the named file. `file` must be a plain file name in that folder: letters, digits, `.`, `_`, and `-`, starting with a letter or digit.

### Staff authentication

| Method | Path               | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------ | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| POST   | `/api/auth/login`  | `{ username, password }` → `{ token, expiresAt, user }`. Five failures from one client address (IPv6 grouped by /64) lock that username there for 15 min. After 50 failures on one account within 15 min from any addresses, every client that has already failed for it is refused; clients without failures, such as the ranger's own device, can still sign in. One client may track at most 20 usernames (`429 demasiados_intentos` beyond that), and rate limits also group IPv6 by /64, so invented usernames cannot fill the tracker. Active locks are never evicted. If the tracker were still full, new clients would get `429 servicio_ocupado` instead of untracked attempts. |
| POST   | `/api/auth/logout` | Revokes the current session.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| GET    | `/api/auth/me`     | Current user and session expiry.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

Passwords are hashed with scrypt, with a minimum of 12 characters. Session tokens are random 256-bit values, and only their SHA-256 hash is stored. They expire after `SESSION_TTL_MINUTES`. Deactivating a user, changing their role, or changing their password revokes their sessions (C04).

### Ranger dashboard (`ranger` or `admin`)

| Method | Path                              | Notes                                                                                                                        |
| ------ | --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/api/staff/incidents`            | `?status=recibida,en_atencion&limit=100&before=<ISO>`. Includes location and visitor name.                                   |
| GET    | `/api/staff/incidents/stream`     | Server-Sent Events: `ready`, `incident.created`, `incident.receipt`, `incident.updated`, `trail-event.*`, `session-expired`. |
| GET    | `/api/staff/incidents/:id`        | Visitor profile, receipts per channel, status/note history. Each view is audited.                                            |
| PATCH  | `/api/staff/incidents/:id/status` | `{ status, note? }`. Invalid transitions → `409` with `allowed`.                                                             |
| POST   | `/api/staff/incidents/:id/notes`  | `{ note }`. Follow-up entry without changing status.                                                                         |
| GET    | `/api/staff/trail-events`         | `?status=pendiente`, `publicado`, or `descartado`.                                                                           |
| POST   | `/api/staff/trail-events`         | Rescue-team notice, published immediately (`source: rescatista`).                                                            |
| PATCH  | `/api/staff/trail-events/:id`     | `{ status }` to publish or discard.                                                                                          |

Stream payloads exclude visitor names, phone numbers, and notes (C08). The dashboard fetches the detail when needed. Consume the stream with `fetch()` and the `Authorization` header. Tokens are never accepted in URLs. The session is re-validated before every event and heartbeat, so the stream ends with `session-expired` as soon as the session is revoked or expires.

### Administration (`admin`)

| Method | Path                                    | Notes                                                                                   |
| ------ | --------------------------------------- | --------------------------------------------------------------------------------------- |
| GET    | `/api/admin/users`                      | List staff accounts.                                                                    |
| POST   | `/api/admin/users`                      | `{ username, displayName, password, role }`.                                            |
| PATCH  | `/api/admin/users/:id`                  | `{ displayName?, role?, password?, active? }`. The last active admin is kept.           |
| POST   | `/api/admin/users/:id/revoke-sessions`  | Revoke all of a user's sessions.                                                        |
| GET    | `/api/admin/beacons`, POST, PATCH `:id` | Beacon registry. Only registered, active beacons can deliver LoRa alerts.               |
| POST   | `/api/admin/beacons/:deviceId/downlink` | `{ command: "reboot" \| "setInterval", value?, confirmed? }` → TTN (`202`/`502`/`503`). |
| POST   | `/api/downlink`                         | Original route (`{ devId, command, value }`), now admin-only.                           |
| GET    | `/api/admin/audit`                      | `?limit=100&before=<id>`. Audit log without visitor data (C14).                         |
| POST   | `/api/admin/retention/run`              | Run retention now (it also runs every `RETENTION_INTERVAL_MINUTES`).                    |

### Gateways

| Method | Path               | Auth                                   | Notes                                                                                                            |
| ------ | ------------------ | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| POST   | `/api/ttn/uplink`  | `X-Webhook-Secret: TTN_WEBHOOK_SECRET` | TTN "uplink message" webhook. Full alerts on `TTN_ALERT_PORT` (10), short alerts on `TTN_SHORT_ALERT_PORT` (12). |
| POST   | `/api/sms/inbound` | `X-Webhook-Secret: SMS_WEBHOOK_SECRET` | `{ from, body }` from the SMS provider.                                                                          |

**LoRa payload (version 1, big-endian, 40 bytes; 48 with signature):**

| Bytes | Field      | Encoding                                               |
| ----- | ---------- | ------------------------------------------------------ |
| 0     | version    | `0x01`                                                 |
| 1–16  | alert ID   | UUID bytes                                             |
| 17    | category   | `1` injury, `2` lost, `3` other                        |
| 18–21 | latitude   | int32, degrees × 10⁶; `0x7FFFFFFF` = no fix            |
| 22–25 | longitude  | int32, degrees × 10⁶; `0x7FFFFFFF` = no fix            |
| 26–27 | accuracy   | uint16 meters; `0xFFFF` = unknown                      |
| 28–31 | created at | uint32 Unix seconds                                    |
| 32–39 | phone      | BCD digits, `0xF` padding; all `0xFF` = none           |
| 40–47 | signature  | First 8 bytes of HMAC-SHA256(`LORA_PAYLOAD_KEY`, 0–39) |

The signature is required when `LORA_PAYLOAD_KEY` is set. LoRaWAN already authenticates each frame with its network and application session keys. The optional signature adds end-to-end protection between the sender and the backend, and its key provisioning is still an open decision. A new alert whose frame counter is not higher than the beacon's last one is rejected as a replay. Counters that restart at 0–1 after a rejoin are accepted.

40 bytes do not fit every LoRaWAN data rate (US915 DR0 carries 11 bytes). For those data rates the beacon sends the short format below. The beacon picks the full format when the current data rate allows it, and the short one otherwise.

**Short LoRa payload (version 1, big-endian, 11 bytes, port `TTN_SHORT_ALERT_PORT`):**

| Bytes | Field     | Encoding                                                                                    |
| ----- | --------- | ------------------------------------------------------------------------------------------- |
| 0     | header    | bits 7–4 version `1`; bit 3 reserved `0`; bit 2 no GPS fix; bits 1–0 category (`1`/`2`/`3`) |
| 1–4   | short ID  | First 4 bytes of the alert UUID                                                             |
| 5–6   | latitude  | uint16 step on the grid; `0xFFFF` = no fix                                                  |
| 7–8   | longitude | uint16 step on the grid; `0xFFFF` = no fix                                                  |
| 9     | accuracy  | uint8 meters; `254` = 254 m or more; `255` = unknown                                        |
| 10    | age       | uint8 minutes the alert waited before this transmission; `255` = 255 or more                |

- **Grid:** `step = round((value − min) / (max − min) × 65534)`, with latitude 20.50 to 20.83 and longitude −103.77 to −103.37. The grid is fixed by the format, not by `SERVICE_AREA_*`. Each step is under 0.7 m, and the error after rounding is under 0.5 m. A position outside the grid must be sent as "no fix", or in the full format.
- **Not carried:** name, phone, and the signature. LoRaWAN frame authentication and the frame-counter check still apply. When `LORA_PAYLOAD_KEY` is set, short alerts are rejected (`403`, audited as `formato_corto_sin_firma`) unless `LORA_ALLOW_UNSIGNED_SHORT=true` accepts them explicitly. That choice trades end-to-end authenticity for coverage at the slowest data rate.
- **Time:** the creation time is TTN's reception time minus the age. The backend clock is used when TTN's time is missing, more than an hour old, or in the future.
- **Matching the alert:** the backend looks for an incident whose UUID starts with the short ID, with the same category, received in the last 24 hours. If none exists, it creates a provisional incident with the ID `<short ID>-0000-8000-8000-000000000000` (a version 8 UUID, never produced by the app) and `partialId: true`. Other channels cannot submit such an ID (`400`), so they can only reach a provisional incident through the audited adoption. When the full alert arrives later through any channel, the provisional incident takes its real UUID and keeps its receipts and history. Each adoption is audited (`incident.adopt_partial`), because a 4-byte prefix is a weaker proof of identity than the full UUID. `GET /api/alerts/<full UUID>` already reports `confirmado` while only the short version has been received.
- **Reference vectors** (also checked in `test/shortFormat.test.js`), for alert `1b4e28ba-2fa1-4d3b-9c2e-0a1b2c3d4e5f`:
  - `injury` at 20.6512, −103.5436, 8 m, sent 3 minutes after creation: `11 1b4e28ba 754a 90e4 08 03`.
  - `lost` without GPS, sent immediately: `16 1b4e28ba ffff ffff ff 00`.
  - Acknowledgment for either: `01 01 1b4e28ba`.

After storing a LoRa alert (new or repeated), the backend queues an acknowledgment downlink on `TTN_ACK_PORT` (11): `0x01 0x01 <alert ID 16 bytes>` for the full format, or `0x01 0x01 <short ID 4 bytes>` (6 bytes) for the short one. Send alerts as unconfirmed uplinks: this acknowledgment already proves the backend stored the alert, and a LoRaWAN-confirmed uplink would spend a second downlink of the device's daily TTN fair-use allowance. `ack` in the response and `ack_status` on the receipt record `en_cola`, `fallido`, or `no_configurado`. A failed acknowledgment never discards the alert.

**SMS text:** `SENDA1 <uuid> <injury|lost|other> <lat>,<lon>[,<accuracy>] <unix-seconds>`, or `SINGPS` instead of coordinates. The sender number becomes the visitor phone; a sender the provider reports in an unusable form drops only the phone, never the alert. SMS is not end-to-end encrypted. Rejected messages are audited without their content.

## Security and privacy controls

| Control | Implementation                                                                                                              |
| ------- | --------------------------------------------------------------------------------------------------------------------------- |
| C02     | Secrets only through environment variables; `.env` is git-ignored; nothing secret has a default.                            |
| C03–C04 | Every staff route re-validates the session and role. Sessions expire and can be revoked. Login lockout.                     |
| C06     | Webhook secrets (constant-time comparison), registered-beacon allowlist, frame-counter replay check, optional HMAC.         |
| C07     | Server-side validation of every field and coordinate range; body size limits (16 KB, 256 KB for TTN).                       |
| C08     | Request logs contain method, path, status, and timing only. The SSE stream carries no names or phones.                      |
| C10     | Closed incidents older than `RETENTION_DAYS` lose name, phone, and notes; coordinates are rounded to ~100 m.                |
| C11–C12 | Idempotent alert IDs, separate delivery and incident states, conflicting reuse rejected.                                    |
| C14     | Audit log for logins, incident views, status changes, moderation, beacon commands, retention, and rejected gateway traffic. |

Also included: security headers, an allowlist CORS policy, and generic `500` responses. Rate limits are counted per IPv4 address or IPv6 /64:

- **Visitor and public routes:** `RATE_LIMIT_ALERTS_PER_MINUTE`, `RATE_LIMIT_REPORTS_PER_MINUTE`, and `RATE_LIMIT_PUBLIC_PER_MINUTE`.
- **Staff and admin routes:** `RATE_LIMIT_STAFF_PER_MINUTE`, separate from the login limit.
- **TTN and SMS webhooks:** only wrong secrets are limited (`RATE_LIMIT_WEBHOOK_FAILURES_PER_MINUTE`, counted per webhook). A correct secret is always accepted, even from a client over that limit, so nobody sharing an address with the provider can block emergency traffic. The trade-off is that the limit does not slow down guessing: the protection is the secret itself. Webhook secrets must have at least 16 characters and should be random (`.env.example` shows a generator command).

TLS is expected to be terminated by the hosting platform or a reverse proxy (set `TRUST_PROXY` to the number of trusted proxy hops there, usually `1`).

## Limitations

- Single process: the rate limiter, login lockout, and SSE bus are in memory. Running several instances needs a shared store and pub/sub.
- Not yet verified: TTN against real devices, an SMS provider, hosting/TLS, and load. Trail and safety content is still illustrative.
- The mobile app integration (persistent queue, transport adapters, displaying `confirmado` only from this acknowledgment) is pending.
