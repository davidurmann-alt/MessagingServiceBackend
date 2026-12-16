# Messaging Service

Headless messaging service that bridges **WhatsApp (Meta Cloud API)** and **Telegram** (the agent channel) with **Guided Boost** (GB), the system of record for people and conversations. There is no UI: customers message the business on WhatsApp, an agent replies from Telegram, and every message is recorded in GB.

## Phase 1 scope

- Inbound WhatsApp webhook: verify signature, persist durably, relay to the agent on Telegram.
- Agent reply from Telegram, sent back to the customer on WhatsApp (subject to the 24h customer-service window).
- Identify the person and record inbound/outbound messages and delivery status in Guided Boost.
- Reliable async delivery through a transactional outbox with retries and backoff.
- `/health` (liveness) and `/ready` (DB readiness).

## Architecture

- **Fastify** HTTP server (webhooks, health) and **Postgres via Drizzle ORM**.
- **Transactional outbox**: webhook handlers persist the message and enqueue jobs in one transaction; an in-process **worker** claims due jobs (with a visibility timeout to reclaim orphaned jobs), runs handlers (relay to Telegram, send WhatsApp, record to GB) and retries with exponential backoff up to `OUTBOX_MAX_ATTEMPTS`.
- **Providers behind interfaces** (WhatsApp, Telegram), so they can be faked in tests.
- **Guided Boost behind an adapter**: everything goes through `GuidedBoostClient` (`src/guidedboost/client.ts`), with a working `FakeGuidedBoostClient` and an `HttpGuidedBoostClient` whose wire mapping is a stub (see "Wiring Guided Boost").
- Migrations (`drizzle/`) run automatically on boot. `getDb` uses node-postgres for `postgres://` URLs and in-process PGlite otherwise.

## Local development

Prerequisites: Node >= 22, npm. Docker is optional.

```
npm ci
cp .env.example .env     # edit as needed
npm run dev
```

Without Docker, run on PGlite (in-process Postgres) with the fake GB: in `.env` set

```
DATABASE_URL=memory://
GUIDED_BOOST_MODE=fake
```

Only `DATABASE_URL` is required; WhatsApp/Telegram settings are optional locally. Other scripts: `npm run build` (emit `dist/`), `npm start` (run built output), `npm run lint` (type-check), `npm run db:generate` / `npm run db:migrate`.

## Testing

```
npx vitest run
```

On Windows, run it from a PowerShell working directory. Tests use PGlite and fakes; no Docker or network needed.

- `test/unit`: pure logic (config, providers, mapping, window rules, etc.).
- `test/integration`: DB repos, outbox worker, webhook endpoints, health/ready, shutdown, validation.
- `test/e2e`: full Phase 1 flows and resilience (inbound -> relay -> reply -> record; failure and retry paths) against fake providers and the fake GB.

The Docker smoke check is deliberately not part of this suite (see below).

## Run with Docker

```
cp .env.example .env     # optional; compose supplies defaults, GB defaults to fake
docker compose up --build
```

This starts Postgres 16 and the service (built from `docker/Dockerfile`: multi-stage, non-root, ships `dist/`, `drizzle/` and production `node_modules`). The service runs migrations on boot and starts once Postgres is healthy. The compose file overrides `DATABASE_URL` to point at the `postgres` service.

- `GET /health`: liveness, no DB.
- `GET /ready`: 200 when the DB responds, 503 otherwise.

Smoke check (needs the stack running; exits non-zero on failure, retries for up to `SMOKE_TIMEOUT_MS`, default 60000):

```
node scripts/smoke.mjs http://localhost:3000
```

See `test/integration/smoke/compose-smoke.md`.

## Configuration reference

Config is validated with zod at boot; empty values count as unset. See `.env.example`.

| Group | Variable | Default | Notes |
|---|---|---|---|
| App | `PORT` | 3000 | |
| App | `NODE_ENV` | development | |
| App | `LOG_LEVEL` | info | fatal, error, warn, info, debug, trace, silent |
| App | `DEFAULT_BRAND` | Himalayan Wonders | |
| DB | `DATABASE_URL` | **required** | `postgres://...` for Postgres; otherwise PGlite (e.g. `memory://`) |
| WhatsApp / Meta | `META_WHATSAPP_PHONE_NUMBER_ID` | | |
| | `META_WHATSAPP_ACCESS_TOKEN` | | |
| | `META_APP_SECRET` | | webhook signature verification |
| | `META_WEBHOOK_VERIFY_TOKEN` | | webhook subscription handshake |
| | `WHATSAPP_BUSINESS_NUMBER` | | |
| WhatsApp / Twilio | `TWILIO_AUTH_TOKEN` | | Twilio Auth Token; validates `X-Twilio-Signature` (inbound + status callbacks) and is the REST credential for Twilio outbound. Inbound route registers only with `PUBLIC_BASE_URL` too |
| | `PUBLIC_BASE_URL` | | external origin Twilio signs against, e.g. `https://svc.onrender.com` (no trailing slash/path); used instead of untrusted proxy headers, and to build the outbound status-callback URL |
| | `WHATSAPP_OUTBOUND_PROVIDER` | `meta` | `meta` or `twilio` — which provider the outbound worker sends through. Default `meta` is unchanged |
| | `TWILIO_ACCOUNT_SID` | | Twilio Account SID (public id). Required when `WHATSAPP_OUTBOUND_PROVIDER=twilio` |
| | `TWILIO_WHATSAPP_FROM` | | explicit sender, e.g. `whatsapp:+17853775983` (no Messaging Service SID). Required when `WHATSAPP_OUTBOUND_PROVIDER=twilio` |
| Telegram | `TELEGRAM_BOT_TOKEN` | | |
| | `TELEGRAM_AGENT_CHAT_ID` | | authorized agent chat — the ONLY chat allowed to reply/send |
| | `TELEGRAM_AGENT_CHAT_IDS` | | optional comma-separated extra **receive-only** relay recipients (agent chat is always included) |
| | `TELEGRAM_REPLY_CHAT_IDS` | | **temporary/opt-in** comma-separated extra chats authorized to **reply** (agent chat always authorized). Replies from these chats are **not** attributed to the agent in Guided Boost. Unset ⇒ only the agent chat can reply |
| | `TELEGRAM_WEBHOOK_SECRET` | | checked against the webhook secret-token header |
| Guided Boost | `GUIDED_BOOST_MODE` | fake | `fake` or `http` |
| | `GUIDED_BOOST_BASE_URL` | | needed for `http` |
| | `GUIDED_BOOST_API_KEY` | | needed for `http` |
| | `LEAD_API_BASE_URL` | | optional fallback for `GUIDED_BOOST_BASE_URL` (GB host the deployment already provides) |
| | `LEAD_API_KEY_MESSAGING` | | optional fallback for `GUIDED_BOOST_API_KEY` (messaging-scoped key only; the caller key `LEAD_API_KEY_CALLER` is never used) |
| | `GUIDED_BOOST_AGENT_EMAIL` | | optional override; otherwise auto-discovered (see below) |
| Outbox | `OUTBOX_MAX_ATTEMPTS` | 8 | |
| | `OUTBOX_BACKOFF_BASE_MS` | 1000 | |
| | `OUTBOX_POLL_INTERVAL_MS` | 1000 | |
| | `OUTBOX_VISIBILITY_TIMEOUT_MS` | 120000 | in-progress jobs older than this are reclaimed |

### Reusing CallScheduler / Guided Boost deployment config

- Effective GB base URL = `GUIDED_BOOST_BASE_URL` ?? `LEAD_API_BASE_URL`; effective key = `GUIDED_BOOST_API_KEY` ?? `LEAD_API_KEY_MESSAGING`. http mode fails fast if either is missing. There is no fallback to any caller key (`LEAD_API_KEY_CALLER` 403s on messaging writes). Do not reuse `CRM_AGENT_EMAIL`, `CRM_AGENT_NAME` or `LEAD_API_KEY_CALLER`.
- **`DATABASE_URL`**: the Messaging Service needs its OWN PostgreSQL database. It runs its own Drizzle migrations that create its own tables. Do NOT point it at the CRM/CallScheduler database: co-mingling the two services' schemas would break the independent-service boundary. The variable name may be shared across deployments, but its value for this service must be a separate database.

### Agent identity discovery

- **`agent_email`** (outbound records) is auto-discovered from `GET /api/messaging/agents` (the enabled `telegram` agent; if several, one serving HW / `DEFAULT_BRAND` is preferred). Resolution order: `GUIDED_BOOST_AGENT_EMAIL` override, then discovery, then the field is omitted. Nothing is invented; a failed lookup never fails the record.
- **Telegram chat id**: `TELEGRAM_AGENT_CHAT_ID` stays authoritative for both the relay target and the agent-chat allowlist. When it is unset and GB is in `http` mode, the chat id is discovered best-effort once at startup (bounded timeout, never blocks or fails boot). If nothing is found the Telegram route stays fail-closed (allowlist admits no one; relay sends alert/retry). It remains locally configurable because the allowlist is a fail-closed security control that must work even when GB is unreachable (preserving the relay-decoupling guarantee), so it must not hard-depend on a live GB call per request.

## Webhook setup

- **WhatsApp (Meta)**: in the Meta app's WhatsApp configuration set the callback URL to `https://<host>/webhooks/whatsapp` and the verify token to `META_WEBHOOK_VERIFY_TOKEN` (handled by the GET handshake). Set `META_APP_SECRET` so POST signatures are verified. Subscribe to the `messages` field.
- **WhatsApp (Twilio)**: for a Twilio-hosted WhatsApp sender, set the "When a message comes in" webhook to `https://<host>/webhooks/twilio/whatsapp` (HTTP POST). The endpoint validates `X-Twilio-Signature` with the official Twilio SDK against `TWILIO_AUTH_TOKEN`, normalizes the form-encoded payload into the same internal inbound event, and feeds the existing pipeline (dedup on `MessageSid`). It replies with empty TwiML. Requires both `TWILIO_AUTH_TOKEN` and `PUBLIC_BASE_URL`; the signature is validated against `PUBLIC_BASE_URL` + the request path, **not** proxy headers.
- **WhatsApp outbound provider (Meta or Twilio):** the outbound worker sends through the provider named by `WHATSAPP_OUTBOUND_PROVIDER` (default `meta`, unchanged). Set it to `twilio` — plus `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, and `TWILIO_WHATSAPP_FROM` (e.g. `whatsapp:+17853775983`, **no** Messaging Service SID) — to send via Twilio `messages.create()`. The outbox, idempotency (`outbound_key`), retry/dead-letter, and Guided Boost recording are identical for both providers. When `twilio` is selected and `PUBLIC_BASE_URL` is set, each send registers a `statusCallback` to `POST /webhooks/twilio/whatsapp/status`, which validates `X-Twilio-Signature`, maps Twilio statuses (`queued/sent/delivered/read/failed/undelivered`) to the internal vocabulary, and feeds the existing status pipeline (deduped per `MessageSid`+status). The **24-hour free-form window** rule is a WhatsApp-platform rule and applies to Twilio too; the existing window gate is correct (outside the window Twilio returns `63016`). Inbound and outbound provider should match for a given number.
- **Telegram**: register the bot webhook (Bot API `setWebhook`) with url `https://<host>/webhooks/telegram` and `secret_token` equal to `TELEGRAM_WEBHOOK_SECRET`.
- In Phase 1 the authorized agent chat is configured by env: `TELEGRAM_AGENT_CHAT_ID`. To mirror inbound inquiries to additional **receive-only** Telegram accounts, set `TELEGRAM_AGENT_CHAT_IDS` (comma-separated); each listed chat gets its own copy of every relay, but only `TELEGRAM_AGENT_CHAT_ID` is authorized to reply (drive WhatsApp sends) — replies from any other chat are ignored by the allowlist. Historical messages are never re-sent; fan-out applies only to new inbound messages.
- **Temporary reply authorization (opt-in):** to let additional chats *reply* (drive WhatsApp sends) during end-to-end testing, set `TELEGRAM_REPLY_CHAT_IDS` (comma-separated). The agent chat (`TELEGRAM_AGENT_CHAT_ID`) is always authorized; this var only *adds* repliers. When unset, behavior is unchanged — only the agent chat can reply and all other chats (including `TELEGRAM_AGENT_CHAT_IDS` recipients) stay receive-only. The reply-authorized set is independent of the receive-only fan-out set, and the same webhook secret, reply-to card mapping, correlation, and idempotency controls apply to every reply. **Identity note:** replies from these extra chats are **not** attributed to the agent in Guided Boost — they are recorded without an `agent_email`, because those chats are not registered GB agents (attribution is keyed on the originating chat matching the agent chat). To revoke, clear `TELEGRAM_REPLY_CHAT_IDS` and redeploy; receive-only behavior is restored immediately for those chats.

Both endpoints must be reachable over public HTTPS (use a tunnel for local testing).

## Wiring Guided Boost (handoff for David)

All GB access is behind the `GuidedBoostClient` interface (`src/guidedboost/client.ts`). A working `FakeGuidedBoostClient` is what runs today (`GUIDED_BOOST_MODE=fake`), and all tests use it.

The HTTP adapter lives entirely in `src/guidedboost/http-client.ts`. The wire format is verified: it is implemented against Guided Boost's actual `/api/messaging/*` schemas (`identify`, `messages`, `message-status`, `agents`, `activity`), authenticated with the `X-Lead-API-Key` header. To go live set `GUIDED_BOOST_MODE=http`, `GUIDED_BOOST_BASE_URL`, `GUIDED_BOOST_API_KEY` (a scoped key) and `GUIDED_BOOST_AGENT_EMAIL`. Http mode fails fast at startup if the URL or key is missing.

**What is still needed to go live** (inputs, not code):

1. The GB base URL and a scoped `X-Lead-API-Key`.
2. `GUIDED_BOOST_AGENT_EMAIL`: David's Phase-1 agent email, sent as `agent_email` on outbound records. It is not invented; get it from `GET /api/messaging/agents` (which also returns his Telegram `chat_id`) or from David directly. If unset, `agent_email` is omitted.

## Known Phase 1 limitations

- Single Telegram agent chat (env-configured); no routing across agents.
- Media is preserved and surfaced to the agent but not downloaded or re-hosted.
- If the 24h WhatsApp window has expired, the reply is blocked and the agent is notified; template messages are not implemented yet.
- Tests run on PGlite; production uses Postgres. Behavior is intended to match but only Postgres is exercised by the compose stack.
- The outbox worker runs in-process and assumes a single service instance.
- The Dockerfile and compose file were authored without a local Docker engine; run the smoke check on first use.
