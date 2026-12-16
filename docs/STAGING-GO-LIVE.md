# Messaging Service — Staging & Go-Live Runbook (Phase 1)

> **No secrets in this file.** It names environment variables only. Put real values
> in an untracked `.env` (local) or your deployment secret store. Never commit values.

This runbook operationalizes connecting the already-built, already-reviewed Phase 1
service to the real Guided Boost, WhatsApp Cloud API, and Telegram environments and
validating it end-to-end. The code is complete and tested on `feat/messaging-service-phase1`
(170 tests, tsc clean, build OK). What remains is deployment + live validation, which
must happen on a reachable staging host — it cannot be done from a sandbox with no
public HTTPS ingress.

---

## 1. Credential hygiene (do this first)

Any credential that has been pasted into a chat, ticket, email, or screenshot is
**compromised** and must be rotated before production:

- **Meta/WhatsApp:** regenerate the access token; **reset the App Secret** (Meta App
  dashboard → Settings → Basic). A reset App Secret invalidates the old one.
- **Telegram:** `@BotFather` → `/revoke` → issue a new bot token.
- Store the new values only in the deployment secret store / local `.env`.

The service already avoids logging secrets (the alerter sanitizes URLs/tokens; errors
are truncated). Keep it that way — never add a log line that prints a token or key.

---

## 2. Exact environment variables the service reads

These are the **canonical names the code actually reads** (`src/config/env.ts`). Note
the WhatsApp ones are prefixed `META_…`, not `WHATSAPP_…` — use these exact names or
the WhatsApp webhook route will not register.

| Variable (exact) | Purpose | Source |
|---|---|---|
| `DATABASE_URL` | Postgres connection (`postgres://…`) | staging/prod DB |
| `GUIDED_BOOST_MODE` | `fake` or `http` — set `http` for real GB | config |
| `GUIDED_BOOST_BASE_URL` | GB host root; adapter appends `/api/messaging/…` | **David** |
| `GUIDED_BOOST_API_KEY` | sent as `X-Lead-API-Key` | **David** (secret) |
| `GUIDED_BOOST_AGENT_EMAIL` | David's Phase-1 agent email, sent as `agent_email` on outbound records (from `GET /api/messaging/agents` or David) | **David** |
| `META_WHATSAPP_ACCESS_TOKEN` | Graph API bearer token | Meta (secret) |
| `META_WHATSAPP_PHONE_NUMBER_ID` | WhatsApp phone number id | Meta |
| `META_APP_SECRET` | HMAC signing secret for webhook verification | Meta (secret) |
| `META_WEBHOOK_VERIFY_TOKEN` | GET-challenge verify token (you generate) | generate, e.g. `openssl rand -hex 32` |
| `WHATSAPP_BUSINESS_NUMBER` | the business number (display/reference) | Meta |
| `TWILIO_AUTH_TOKEN` | Twilio Auth Token; validates `X-Twilio-Signature` on `/webhooks/twilio/whatsapp`. Only needed if the WhatsApp number is managed via Twilio | Twilio (secret), optional |
| `PUBLIC_BASE_URL` | external origin Twilio signs against, e.g. `https://<staging-host>` (no trailing slash/path). Required with `TWILIO_AUTH_TOKEN`; also builds the outbound status-callback URL | config, optional |
| `WHATSAPP_OUTBOUND_PROVIDER` | `meta` (default) or `twilio` — which provider the outbound worker sends through. Keep `meta` unless cutting a number over to Twilio | config |
| `TWILIO_ACCOUNT_SID` | Twilio Account SID (public id, `AC…`). Required when provider=twilio | Twilio, optional |
| `TWILIO_WHATSAPP_FROM` | explicit sender, e.g. `whatsapp:+17853775983` (no Messaging Service SID). Required when provider=twilio | Twilio, optional |
| `TELEGRAM_BOT_TOKEN` | bot token | Telegram (secret) |
| `TELEGRAM_AGENT_CHAT_ID` | David's numeric Telegram chat id (the only chat allowed to reply) | obtain live (§5) |
| `TELEGRAM_AGENT_CHAT_IDS` | optional comma-separated **receive-only** extra recipients (David always included) | optional |
| `TELEGRAM_REPLY_CHAT_IDS` | **temporary/opt-in** comma-separated extra chats allowed to **reply** (David always allowed); replies from these chats are not attributed to David in GB. Unset ⇒ only David can reply | optional (§5a) |
| `TELEGRAM_WEBHOOK_SECRET` | secret-token for `/webhooks/telegram` (you generate) | generate |
| `DEFAULT_BRAND` | defaults to `Himalayan Wonders` | config |
| `OUTBOX_*` | worker tuning (sensible defaults) | config |

**Reusing the CallScheduler / Guided Boost deployment config**

| Variable | Role |
|---|---|
| `LEAD_API_BASE_URL` | optional fallback for `GUIDED_BOOST_BASE_URL` (`https://guided-boost.lovable.app`) |
| `LEAD_API_KEY_MESSAGING` | optional fallback for `GUIDED_BOOST_API_KEY` (messaging scope) |

Precedence: `GUIDED_BOOST_BASE_URL` ?? `LEAD_API_BASE_URL`; `GUIDED_BOOST_API_KEY` ?? `LEAD_API_KEY_MESSAGING`.
Never use `LEAD_API_KEY_CALLER` (403s on messaging writes) nor `CRM_AGENT_EMAIL`/`CRM_AGENT_NAME`.

**`DATABASE_URL` decision:** the Messaging Service requires its OWN PostgreSQL database
(it runs its own Drizzle migrations and creates its own tables). Do NOT point it at the
CRM/CallScheduler database: co-mingling the two services' schemas violates the
independent-service boundary. The variable name may be shared across deployments; its
value here must be a separate database.

**Agent identity discovery:** `agent_email` is auto-discovered from `GET /api/messaging/agents`
(override: `GUIDED_BOOST_AGENT_EMAIL`; omitted if neither is available). The Telegram chat id
is auto-discovered at startup when `TELEGRAM_AGENT_CHAT_ID` is unset (http mode, best effort,
never blocks boot), but remains locally configurable and authoritative: the agent-chat
allowlist is a fail-closed security control that must function even if GB is unreachable
(preserving relay decoupling), so it cannot depend on a live GB call per request. If
discovery yields nothing the Telegram route stays fail-closed. Recommended: still set
`TELEGRAM_AGENT_CHAT_ID` explicitly in production.

> **Naming note:** an earlier spec draft listed `WHATSAPP_ACCESS_TOKEN`,
> `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN`. The code
> uses the `META_…` names above (per "follow the existing configuration system"). If
> you would prefer the service to also accept the `WHATSAPP_…` names as aliases, that's
> a small, reviewed code change — say the word.

In `http` mode the service **fails fast at boot** if `GUIDED_BOOST_BASE_URL` or
`GUIDED_BOOST_API_KEY` is missing — intentional, so a half-configured client never runs.

---

## 2a. Exact commands (verified against `package.json` + routes)

Placeholders in `<…>` are set via env/secrets — never inline real values.

```bash
# Install + build (produces dist/server.js)
npm ci
npm run build

# Run database migrations (standalone CLI; reads DATABASE_URL, applies drizzle/0000–0002).
# Migrations ALSO run automatically on service boot — this is for an explicit pre-deploy run.
DATABASE_URL="postgres://<user>:<pass>@<host>:5432/<db>" npm run db:migrate

# Start the service (loads ./.env if present; in a container, env comes from the environment block)
npm start
#   dev loop instead: npm run dev

# Health (liveness) — expect HTTP 200 {"status":"ok"}
curl -fsS https://<staging-host>/health

# Readiness (DB reachable + migrations applied) — expect 200; 503 if DB down
curl -fsS https://<staging-host>/ready

# Configure the Telegram webhook (secret_token must equal TELEGRAM_WEBHOOK_SECRET)
curl -fsS -X POST "https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/setWebhook" \
  --data-urlencode "url=https://<staging-host>/webhooks/telegram" \
  --data-urlencode "secret_token=<TELEGRAM_WEBHOOK_SECRET>"

# Obtain David's Telegram chat id (after David sends the bot a message) → result[].message.chat.id
curl -fsS "https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/getUpdates"
# then set TELEGRAM_AGENT_CHAT_ID=<that numeric id>

# GB reachability only (does NOT hit a guessed endpoint; any status incl 401/404 proves reachable)
curl -sS -o /dev/null -w "%{http_code}\n" "https://<GUIDED_BOOST_BASE_URL>/"
```

**Meta WhatsApp webhook** is configured in the Meta App dashboard (not a curl): App →
WhatsApp → Configuration → Callback URL `https://<staging-host>/webhooks/whatsapp`,
Verify token = `META_WEBHOOK_VERIFY_TOKEN`, subscribe to the `messages` field. Meta then
calls `GET /webhooks/whatsapp` to verify; inbound `POST`s are HMAC-verified against
`META_APP_SECRET`.

**Verify Guided Boost connectivity (real):** there is no guessed health path — do NOT
probe invented endpoints. Once the base URL, scoped key and `GUIDED_BOOST_AGENT_EMAIL` (§7) are set and
`GUIDED_BOOST_MODE=http`, the real connectivity test is **one controlled `identify`**
observed end-to-end via a staging inbound message (§8 step 2–3).

---

## 3. Blockers to a real end-to-end test (what's genuinely needed)

1. **A reachable staging host** (public HTTPS) running the service + a real Postgres.
   Meta/Telegram push webhooks to it; a sandbox cannot receive them.
2. **Guided Boost wire contract** — verified: the adapter is implemented against David's
   actual `/api/messaging/*` schemas. Nothing to confirm; only the inputs in item 3 are needed.
3. **`GUIDED_BOOST_BASE_URL`, a scoped `GUIDED_BOOST_API_KEY` and `GUIDED_BOOST_AGENT_EMAIL`** (not yet provided).
4. **`TELEGRAM_AGENT_CHAT_ID`** — David's numeric chat id (obtain per §5).
5. **Rotated credentials** (per §1).

Until 1–3 are in place, the service runs correctly in `GUIDED_BOOST_MODE=fake` but
cannot complete a real GB round-trip.

---

## 4. Deploy to staging

1. Provision Postgres; set `DATABASE_URL`.
2. Build & run the container (`docker/Dockerfile`, `docker-compose.yml`). Migrations
   (`drizzle/0000–0002`) run automatically on boot. *(Docker was authored but not
   executed in the build sandbox — the first `docker compose up --build` is its first
   real run; validate it here.)*
3. Set all §2 env vars in the deployment secret store. Set `GUIDED_BOOST_MODE=http`
   only once the §7 inputs are in hand; otherwise keep `fake` to validate the non-GB path first.
4. Confirm liveness/readiness:
   - `GET /health` → 200 (liveness)
   - `GET /ready` → 200 (DB reachable, migrations applied); 503 if DB down.

---

## 5. Obtain `TELEGRAM_AGENT_CHAT_ID` (David's chat)

1. David opens the bot (`t.me/<bot-username>`) and sends it any message (e.g. `/start`).
2. Read the chat id once, out-of-band (do **not** bake the token into anything):
   `curl "https://api.telegram.org/bot<TOKEN>/getUpdates"` → `result[].message.chat.id`.
3. Set `TELEGRAM_AGENT_CHAT_ID` to that numeric id. The service's **agent-chat
   allowlist** then ignores any update from a different chat (fail-closed).

---

## 5a. Temporary reply authorization for extra chats (`TELEGRAM_REPLY_CHAT_IDS`)

Use this only to let a non-agent Telegram account drive WhatsApp sends during
end-to-end testing. It is **opt-in** and leaves the default fail-closed behavior
unchanged when unset.

**Enable**

1. Obtain the extra chat's numeric id the same way as §5.
2. In Render, set `TELEGRAM_REPLY_CHAT_IDS` to that id (comma-separated for several),
   e.g. `TELEGRAM_REPLY_CHAT_IDS=9103421297`, and redeploy.
3. `TELEGRAM_AGENT_CHAT_ID` (David) stays authorized automatically — this var only
   *adds* repliers. Every reply still requires the correct webhook secret, a reply to a
   valid inquiry card (or confirm prompt), and passes through the same correlation,
   idempotency, and retry controls.

**Identity limitation (Guided Boost):** replies from these extra chats are **not**
attributed to David in GB. They are recorded **without** an `agent_email`, because the
originating chat does not match the agent chat and the extra chat is not a registered GB
agent. This is deliberate — the service never silently records another person's reply as
David. If you need correct attribution for that person, register them as a GB agent first
(out of scope for this temporary authorization).

**Disable (restore receive-only)**

1. In Render, **remove** `TELEGRAM_REPLY_CHAT_IDS` (clear the value) and redeploy.
2. After the redeploy, only `TELEGRAM_AGENT_CHAT_ID` is authorized to reply; the
   previously-added chats are immediately receive-only again (their updates are ignored
   by the allowlist). No code change or data migration is required.
3. Verify: send a message from the de-authorized chat as a reply to a card — the service
   returns `200` and enqueues **no** WhatsApp send (confirm via logs / outbox: no
   `wasend` job for that update).

---

## 6. Register webhooks (public URL required)

- **WhatsApp (Meta App → WhatsApp → Configuration):**
  - Callback URL: `https://<staging-host>/webhooks/whatsapp`
  - Verify token: the value of `META_WEBHOOK_VERIFY_TOKEN`
  - Subscribe to the `messages` field. Meta calls `GET /webhooks/whatsapp` to verify;
    the service echoes the challenge when mode + token match.
  - Inbound `POST`s are HMAC-verified against `META_APP_SECRET` (bad signature → 401).
- **Telegram:**
  `curl -X POST "https://api.telegram.org/bot<TOKEN>/setWebhook" -d url=https://<staging-host>/webhooks/telegram -d secret_token=<TELEGRAM_WEBHOOK_SECRET>`
  The service checks the `X-Telegram-Bot-Api-Secret-Token` header (mismatch → 401) and
  the agent-chat allowlist.

---

## 7. Guided Boost contract — verified; inputs needed before `GUIDED_BOOST_MODE=http`

The adapter (`src/guidedboost/http-client.ts`) is implemented against David's actual
schemas, base `/api/messaging/`, header `X-Lead-API-Key` on every call:
`POST identify`, `POST messages` (inbound and outbound), `POST message-status`,
`GET agents`, `GET activity`. The mapping is verified; what is still needed to go live:

1. **Base URL** (`GUIDED_BOOST_BASE_URL`).
2. **Scoped `X-Lead-API-Key`** (`GUIDED_BOOST_API_KEY`; read + write messaging scopes).
3. **`GUIDED_BOOST_AGENT_EMAIL`** — David's Phase-1 agent email. Not invented: obtain it
   from `GET /api/messaging/agents` (which also returns his Telegram `chat_id`, useful
   for `TELEGRAM_AGENT_CHAT_ID`) or from David directly. If unset, `agent_email` is omitted
   from outbound records.

Behavior notes: GB stores each message once per `provider_message_id` (a duplicate returns
`created:false`, treated as success); a `message-status` 404 means the message is not
recorded yet and is retried; 400/401/403 dead-letter immediately with an alert.
Still worth one controlled call per operation (§8) before real customer traffic.

---

## 8. Controlled validation sequence (do before customer traffic)

1. `/health` 200 · `/ready` 200 · migrations applied.
2. GB connectivity: one controlled `identify` against the real base URL + key returns a
   parseable conversation/person/lead/owner/activity.
3. Send a controlled WhatsApp message from a test handset to the business number →
   confirm: inbound persisted, deduped, recorded in GB, relayed to Telegram with the
   guest card (first name · trip · phone · lead owner/`unassigned`).
4. Reply from Telegram (reply-to the relayed message) → confirm the customer receives
   the WhatsApp reply from the **business number** (never David's number), and the
   outbound is recorded in GB.
5. Confirm `sent/delivered/read` status updates propagate to GB.
6. Duplicate webhook (same Meta message id twice) → exactly one logical message/card.
7. Multi-message POST → each message persisted/processed independently.
8. GB 5xx (or brief outage) → the Telegram relay still reaches David; the inbound is not
   lost; GB record completes on recovery.
9. Reply after the 24h window → no free-form send; the attempt is recorded `failed`
   (`window_expired_no_template`) and David gets the "⛔ Reply not sent …" notice.
10. Inbound media (photo/voice/document) → not dropped; reference stored; David notified.

---

## 9. Observability checklist

- Structured JSON logs (pino) with a correlation id threaded inbound → outbox → worker.
- Outbox retry/backoff logged; dead-letter fires a sanitized Telegram alert.
- `/health` (liveness) and `/ready` (DB readiness). Graceful shutdown drains in-flight
  outbox work before closing the DB.
- Confirm no secret appears in any log line during the §8 run.

---

## 10. Production-readiness classification (honest)

- **Code:** ready for staging. All Phase-1 behavior is implemented and unit/integration/
  e2e-tested against fakes; the GB adapter matches David's verified contract.
- **Live E2E:** **blocked** until a reachable staging host is deployed, the GB base URL, scoped key and
  agent email are provided, `TELEGRAM_AGENT_CHAT_ID` is obtained, and
  credentials are rotated.
- **Production:** not until the §8 staging sequence has actually passed on real
  providers. Do not claim production readiness before that.
