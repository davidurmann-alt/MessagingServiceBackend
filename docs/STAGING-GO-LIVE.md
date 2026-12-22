# Messaging Service — Staging & Go-Live Runbook (Dec 21 contract)

> **No secrets in this file.** It names environment variables only. Put real values
> in an untracked `.env` (local) or your deployment secret store. Never commit values.

This runbook validates the **Dec 21 messaging contract** implementation (commit
`969f8fe`) against the real Guided Boost, WhatsApp (Meta Cloud API / Twilio), and
Telegram environments. It supersedes the earlier Phase-1 runbook, which only covered
`identify / messages / message-status / agents / activity`.

**What "done in code" means vs "verified live" — read this first.** The service passes
**406 automated tests** (unit + integration) with `tsc` clean and a clean build. Those
tests run against a **deterministic in-memory fake** of Guided Boost and **mocked** HTTP
(nock) — they prove *our code behaves correctly against the contract as written in
`messaging.md`*. **They do NOT prove that the live Guided Boost returns those exact
shapes.** In particular, the endpoints added since Phase 1 —
`agent-link`, `relay-messages`, `claim`, `release`, `conversations`, `link-email`
(and the assistant-data endpoints `trips`, `knowledge`, `conversation-facts`) — have
**never been exercised against the real Guided Boost**. Verifying them live is the main
purpose of this runbook. **Do not call staging production-ready because the test suite is
green.**

---

## 1. Credential hygiene (do this first)

Any credential pasted into a chat, ticket, email, or screenshot is **compromised** and
must be rotated before production:

- **Meta/WhatsApp:** regenerate the access token; **reset the App Secret** (Meta App
  dashboard → Settings → Basic). Resetting invalidates the old secret.
- **Telegram:** `@BotFather` → `/revoke` → issue a new bot token.
- **Guided Boost:** if the `X-Lead-API-Key` was ever exposed, ask David to rotate it.
- Store new values only in the deployment secret store / local `.env`.

The service avoids logging secrets (the alerter sanitizes URLs/tokens; errors are
truncated; the admin API masks phone numbers to last-4). Keep it that way — never add a
log line that prints a token, key, or full phone number.

---

## 2. Prerequisites and staging environment

A real end-to-end test needs, at minimum:

1. **A reachable staging host** with public HTTPS ingress (Meta and Telegram push
   webhooks to it; a sandbox cannot receive them).
2. **Its own PostgreSQL database** — the service runs its own Drizzle migrations and owns
   its tables. **Do NOT point `DATABASE_URL` at the CRM/CallScheduler database**; that
   violates the service boundary. The variable name may be shared across deployments, but
   the value here must be a separate database.
3. **Guided Boost inputs** (base URL, scoped key, agent email) — see §3.
4. **Telegram** bot token + webhook secret; **Meta** (or **Twilio**) WhatsApp credentials.
5. **Rotated credentials** (per §1).

Until 1–3 are in place, the service runs correctly in `GUIDED_BOOST_MODE=fake` (which
**writes nothing to Guided Boost**) and cannot complete a real GB round-trip.

### 2a. Exact environment variables the code reads (`src/config/env.ts`)

WhatsApp variables are prefixed `META_…`, **not** `WHATSAPP_…` — use these exact names or
the Meta webhook route will not register.

| Variable (exact) | Purpose | Required? |
|---|---|---|
| `DATABASE_URL` | Postgres connection (`postgres://…`). Its **own** DB. | **Required** (only hard-required secret; boot fails fast without it) |
| `GUIDED_BOOST_MODE` | `fake` (default) or `http`. **Set `http` in staging/prod.** | Required for live GB |
| `GUIDED_BOOST_BASE_URL` | GB host root; adapter appends `/api/messaging/…` | **David** (http mode) |
| `GUIDED_BOOST_API_KEY` | sent as `X-Lead-API-Key`; read+write messaging scope | **David**, secret (http mode) |
| `GUIDED_BOOST_AGENT_EMAIL` | the Phase-1 agent email, sent as `agent_email` on outbound records | **David** (else `agent_email` is omitted) |
| `LEAD_API_BASE_URL` | fallback for `GUIDED_BOOST_BASE_URL` | optional |
| `LEAD_API_KEY_MESSAGING` | fallback for `GUIDED_BOOST_API_KEY` (messaging scope) | optional |
| `META_WHATSAPP_PHONE_NUMBER_ID` | WhatsApp phone number id | Meta inbound/outbound |
| `META_WHATSAPP_ACCESS_TOKEN` | Graph API bearer token | Meta, secret |
| `META_APP_SECRET` | HMAC secret for webhook verification | Meta, secret (route only mounts when set) |
| `META_WEBHOOK_VERIFY_TOKEN` | GET-challenge verify token (you generate) | Meta |
| `WHATSAPP_BUSINESS_NUMBER` | business number (display/reference) | Meta |
| `WHATSAPP_INBOUND_PROVIDER` | `meta` (default) or `twilio` — which provider **processes** inbound | config |
| `WHATSAPP_OUTBOUND_PROVIDER` | `meta` (default) or `twilio` — which provider **sends** outbound | config |
| `TWILIO_AUTH_TOKEN` | validates `X-Twilio-Signature`; also the REST credential | Twilio, optional |
| `TWILIO_ACCOUNT_SID` | Twilio Account SID (`AC…`) | required when provider=twilio |
| `TWILIO_WHATSAPP_FROM` | explicit sender, e.g. `whatsapp:+17853775983` | required when provider=twilio |
| `PUBLIC_BASE_URL` | external origin Twilio signs against (no trailing slash/path); builds the status-callback URL | required with Twilio |
| `TELEGRAM_BOT_TOKEN` | bot token | Telegram, secret (route only mounts when set) |
| `TELEGRAM_WEBHOOK_SECRET` | `X-Telegram-Bot-Api-Secret-Token` for `/webhooks/telegram` (you generate) | Telegram (route only mounts when set) |
| `TELEGRAM_AGENT_CHAT_ID` | the primary agent's numeric chat id (bootstrap reply authorization) | recommended (see §5) |
| `TELEGRAM_AGENT_CHAT_IDS` | optional comma-separated **receive-only** extra recipients | optional |
| `TELEGRAM_REPLY_CHAT_IDS` | optional comma-separated extra chats allowed to **reply** (bootstrap floor; see §5/§7) | optional |
| `ADMIN_API_KEY` | mounts the read-only `/admin` HTTP API (fail-closed; `X-Admin-Key`, constant-time) | optional |
| `ADMIN_AGENT_EMAILS` | comma-separated agent emails granted `is_admin` in the registry at boot | optional (needed for §8 admin tests) |
| `DEFAULT_BRAND` | defaults to `Himalayan Wonders` | config |
| `OUTBOX_MAX_ATTEMPTS` / `OUTBOX_BACKOFF_BASE_MS` / `OUTBOX_VISIBILITY_TIMEOUT_MS` / `OUTBOX_POLL_INTERVAL_MS` | worker tuning (defaults 8 / 1000 / 120000 / 1000) | config |

Precedence: `GUIDED_BOOST_BASE_URL` ?? `LEAD_API_BASE_URL`; `GUIDED_BOOST_API_KEY` ??
`LEAD_API_KEY_MESSAGING`. Never use `LEAD_API_KEY_CALLER` (lacks messaging scope → 403).

**Safety guard (new):** in `http` mode the service **fails fast at boot** if the base URL
or key is missing. In any non-`http` mode it now **logs a warning** that the fake client
is active and nothing is written to GB — **escalated to an error-level log when
`NODE_ENV=production`**. If you set `GUIDED_BOOST_MODE=http` and still see that log, the
mode did not take effect.

---

## 3. Guided Boost HTTP configuration

1. Set `GUIDED_BOOST_MODE=http`.
2. Provide `GUIDED_BOOST_BASE_URL`, `GUIDED_BOOST_API_KEY`, `GUIDED_BOOST_AGENT_EMAIL`
   (from David, or `GUIDED_BOOST_AGENT_EMAIL` can be read from `GET /api/messaging/agents`
   which also returns the agent's Telegram `chat_id`).
3. Confirm with David that the messaging key is **authorized for all the endpoints in
   §4** (not just the Phase-1 subset) and that those endpoints are deployed on the GB host.
4. All calls go to base `/api/messaging/…` with header `X-Lead-API-Key` on every request,
   a 10-second timeout, and retry handled by the outbox (5xx/503/429/408 and
   message-status-404 are retried; 400/401/403/409 are permanent).

**Reachability-only probe (safe, changes nothing):**
```bash
# Any status (incl 401/404) proves the host is reachable. Do NOT probe invented paths.
curl -sS -o /dev/null -w "%{http_code}\n" "https://<GUIDED_BOOST_BASE_URL>/"
```

---

## 4. Guided Boost endpoint verification (the core live-integration gap)

**Status: NOT verified against live GB.** Each endpoint below is implemented in
`src/guidedboost/http-client.ts` against the `messaging.md` schema and covered by
automated tests **against a fake**. Run **one controlled call per endpoint** against the
real GB and confirm the response parses and matches `messaging.md`. Use a **test number
on `INBOUND_QA_NUMBERS`** (David adds them) so no real lead/agent is touched.

For every row: **Real integration = YES.** Safety: use test numbers/leads; a knowledge
proposal made while testing is an unapproved draft — tell David which to delete.

| Endpoint | How to exercise | Expected (per `messaging.md`) |
|---|---|---|
| `POST identify` | Send one controlled inbound (test number) | 200 with `conversation_id`, `person_id`, `lead.lead_id`, `case`, `routing`, `owner` (or null), `agents` |
| `POST messages` | Follows identify automatically on inbound/outbound | 201 first time; 200 `created:false` on the same `provider_message_id` |
| `POST message-status` | Triggered by a WhatsApp delivery receipt | 200 `changed:true/false`; **404 = not recorded yet → retried** |
| `GET agents` | Boot roster sync; or probe once | `{ agents: [...] }`; each with `agent_email`, `chat_id`, `enabled`, `brands` |
| `GET activity` | Optional | `{ agents: { active, last_active_at, window_minutes } }` |
| `POST agent-link` | Telegram `/start` + share own contact (§5) | `{ linked:true, agent:{…} }` for an approved number; `{ linked:false, agent:null }` otherwise |
| `POST relay-messages` | Fires automatically on every bot↔agent line (non-blocking) | 201 first time; 200 `created:false` on repeat; `recorded:false` if the chat is no agent |
| `POST claim` | Reply to an unassigned guest's card (§7) | 200 `claimed:true` (owner set); **409 `claimed:false` with `why` + `owner`** on a lost race; 403 if not a brand agent |
| `POST release` | `/release <note>` on a card (§7) | 200 `released:false` + `ask` when GB needs placement; 200 `released:true` + `routing` once placed; 400 (no note/bad colleague); 409 (not owner / booked call) |
| `GET conversations` | `/mine`, `/unassigned`, `/awaiting` (§7–§8) | `{ conversations: [...] }` filtered by `agent_email` / `unassigned=1` / `awaiting=1` |
| `POST link-email` | Guest sends an email in-message (§5) | `{ linked:true, owner:{…} }` or `{ linked:false, owner:null }` — and **nothing else** |

**Do not** claim any of these verified until you have observed a real 2xx/expected status
and a parseable body. Record each in the §12 checklist.

---

## 5. Telegram agent registration and contact verification

The bot talks only to people approved in advance (agents known by the WhatsApp number on
their GB record). Sign-up is how an unknown chat becomes an authorized agent.

**Setup:** set `TELEGRAM_BOT_TOKEN` + `TELEGRAM_WEBHOOK_SECRET`, then register the webhook:
```bash
curl -fsS -X POST "https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/setWebhook" \
  --data-urlencode "url=https://<staging-host>/webhooks/telegram" \
  --data-urlencode "secret_token=<TELEGRAM_WEBHOOK_SECRET>"
```

| Test | What to do | Expected | Real? / Safety |
|---|---|---|---|
| Sign-up prompt | From a non-agent chat send `/start` (also `/signup`, `/link`) | Bot replies with a **"share contact" button** only | YES. No guest data exposed. |
| Verified link | Tap the button to share **your own** number | GB `agent-link` called; on `linked:true` a `✅ linked` reply and a registry row for this chat | YES. Needs the number on GB's roster. |
| Forged contact refused | Share a **forwarded / typed** contact (`user_id` ≠ sender id) | `⚠️ share your OWN number` — **GB never called** | YES. Confirms a typed number cannot register. |
| Not on roster | Share an own number that GB does not approve | `❌ not on the roster` — nothing else, no relay | YES. No reason leaked. |

**Primary agent chat id (bootstrap floor):** after the primary agent messages the bot,
read the id out-of-band and set `TELEGRAM_AGENT_CHAT_ID`:
```bash
curl -fsS "https://api.telegram.org/bot<TOKEN>/getUpdates"   # result[].message.chat.id
```

**Link-email (guest side):** when an **unrecognised** guest's inbound message contains an
email address, the service calls `link-email`. GB decides whether it links; **nothing is
exposed to the guest**. On `linked:true` the chat routes to the owning agent and that
**agent** is notified. Verify with a test number whose email GB maps to an agent.

---

## 6. Owner-based routing and fallback

Routing is **identify-first**: a card goes only to the chats GB routed it to
(`routing.recipients`, resolved via the registry), **never broadcast to every agent**.

| Test | What to do | Expected | Real? |
|---|---|---|---|
| Known owner | Inbound from a guest GB reports as owned | Card delivered **only** to the owner's private chat | YES (needs live GB owner data) |
| Unassigned | Inbound from a guest with no owner | Card to the brand's configured recipients (or admin fallback) | YES |
| **GB outage** | Brand-new guest while GB is unreachable | Relay **waits** a few attempts for identify, then falls back to the **admin fallback chats** (`TELEGRAM_REPLY_CHAT_IDS` / `TELEGRAM_AGENT_CHAT_ID`) — **not a broadcast**; the inbound is not lost; GB record completes on recovery | YES (induce a brief GB outage) |
| No cross-agent leak | Second agent inspects their own chat | They see only their own + their brand's unassigned guests, never another agent's | YES (needs a second agent) |

---

## 7. Claim, takeover and release workflows

**Reply authorization (new, registry-based):** a chat may drive sends if it is in the
bootstrap allowlist (`TELEGRAM_AGENT_CHAT_ID` / `TELEGRAM_REPLY_CHAT_IDS`) **or** it maps
to an **active** agent in the registry (how a chat linked via §5 becomes authorized
without an env change or restart). Unknown/inactive chats are ignored (fail-closed), and a
registry/DB error fails closed too.

| Test | What to do | Expected | Real? / Safety |
|---|---|---|---|
| Claim on reply | Reply (reply-to the card) to an **unassigned** guest | `claim` → 200 → reply forwarded to the guest **from the business number**; ownership recorded | YES |
| Lost race (409) | Two agents reply to the same unassigned card at once | One 200 (forwards); the other **409** → reply **not** sent, `🔒 <owner> has this guest` | YES (two agents) |
| Not a brand agent (403) | A reply from an agent not on the brand | Reply not sent; `⚠️ not set up to reply to this guest` | YES |
| Takeover | `/take <reason>` on another agent's card | `claim` with `reason` → ownership moves; previous owner notified by GB; **no message text forwarded** | YES |
| Release (multi-step) | `/release <note>` on your card | GB `release` with the note, no hint → **`ask`**; bot shows the question + colleague menu; your answer (email / number / "unknown") re-calls release with the hint | YES |
| Release placed | Answer the ask | 200 `released:true`; local ownership updated to GB's `routing`; the new recipient(s) get a `🔄 Guest handed to you` note | YES |
| Release guards | `/release` with no note; or release when you're not the owner | Empty note → prompt for a note (no GB call); non-owner → `🔒 only the current owner can release` (local guard + GB 409) | YES |

**Release is NOT the hand-back to the AI assistant** — that is the service's own speaking
state and needs no GB call. Releasing changes **ownership in GB**.

Pending release state survives a restart (stored in `telegram_relays`); an interrupted
ask can be answered later. Duplicate reply webhooks are de-duplicated by the outbox
idempotency key, so a guest never gets two copies and ownership isn't changed twice.

---

## 8. Admin-only `/unassigned` and `/awaiting`

**Setup:** grant admin by listing the agent's email in `ADMIN_AGENT_EMAILS` (applied at
boot via the registry's `is_admin` flag; the primary agent may also be admin).

| Test | What to do | Expected | Real? |
|---|---|---|---|
| Admin view | An **admin** agent sends `/unassigned` or `/awaiting` | `conversations` list (`unassigned=1` / `awaiting=1`); formatted list or an empty-state message | YES (live GB) |
| Non-admin blocked | A **non-admin** agent sends the same | `🔒 That view is for admins only.` | YES |
| `/mine` | Any authorized agent sends `/mine` | Their own guests (`conversations?agent_email=…`), or an empty-state message | YES |

Optional read-only HTTP admin API (mounts only when `ADMIN_API_KEY` is set; `X-Admin-Key`,
constant-time): `GET /admin/agents`, `GET /admin/conversations` (phones masked to last-4).
Note: `/admin/conversations` currently reports a placeholder `assignmentState:"unassigned"`
even when ownership is set — a known cosmetic gap (see §13), not a routing issue.

---

## 9. WhatsApp inbound and outbound verification

**Meta setup:** Meta App → WhatsApp → Configuration → Callback URL
`https://<staging-host>/webhooks/whatsapp`, Verify token = `META_WEBHOOK_VERIFY_TOKEN`,
subscribe to `messages`. Meta calls `GET /webhooks/whatsapp` to verify; inbound `POST`s
are HMAC-verified against `META_APP_SECRET` (bad signature → 401).

**Twilio setup (only if the number is on Twilio):** set `TWILIO_AUTH_TOKEN`,
`PUBLIC_BASE_URL`, and (for outbound) `WHATSAPP_OUTBOUND_PROVIDER=twilio`,
`TWILIO_ACCOUNT_SID`, `TWILIO_WHATSAPP_FROM`. Signature is validated against the URL
rebuilt from `PUBLIC_BASE_URL`, not forwarded headers.

| Test | What to do | Expected | Real? / Safety |
|---|---|---|---|
| Inbound | Send a controlled WhatsApp message from a **test handset** to the business number | Inbound persisted + deduped; recorded in GB; relayed to Telegram with the guest card (first name · trip · phone · owner/`unassigned`) | YES. Test handset only. |
| Outbound | Reply from Telegram (reply-to the card) | Guest receives the reply **from the business number** (never a personal number); outbound recorded in GB | YES |
| Status | Observe delivery receipts | `sent/delivered/read` propagate to GB; out-of-order updates don't move a status backward | YES |
| 24h window | Reply after 24h with no template | No free-form send; recorded `failed` (`window_expired_no_template`); the agent gets a "⛔ Reply not sent" notice | YES |
| Media | Inbound photo/voice/document | Not dropped; reference stored; agent notified | YES |
| Dedup | Same Meta message id twice | Exactly one logical message/card | YES |
| Provider isolation | With `WHATSAPP_INBOUND_PROVIDER` set | Only the selected provider ingests; the other quiet-acks 200 (no duplicate relay) | YES |

---

## 10. Outbox retry, failure and recovery

| Test | What to do | Expected | Real? |
|---|---|---|---|
| Transient GB error | Induce a GB 5xx/timeout on a record call | Job retried with exponential backoff; completes on recovery; the Telegram relay still reached the agent | YES (or partly observable in staging) |
| Permanent error | A 400/401/403 from GB | Job **dead-letters** and fires a **sanitized** Telegram alert | YES |
| Crash recovery | Restart the service mid-processing | A claimed job is reclaimed after the visibility timeout (`OUTBOX_VISIBILITY_TIMEOUT_MS`, 120s) and re-runs; nothing silently lost | YES |
| Idempotency | Replay a webhook | No duplicate GB record, no duplicate guest message (stable idempotency keys) | Partly automated; confirm live |

**Known reliability edges (operational, pre-existing — monitor):** a handler that runs
longer than the 120s visibility timeout can be reclaimed and run concurrently; a job that
*crashes the process* is reclaimed without incrementing `attempts`, so it won't
dead-letter. There are no backlog/stale-job metrics yet — alerting is per-dead-letter only.

---

## 11. Security checks and secret handling

| Check | Expected |
|---|---|
| Telegram webhook secret | Missing/wrong `X-Telegram-Bot-Api-Secret-Token` → 401; constant-time compare; route mounts only when the secret is set |
| Meta signature | Bad HMAC → 401; route mounts only when `META_APP_SECRET` is set |
| Twilio signature | Fails closed on missing token/signature; URL rebuilt from `PUBLIC_BASE_URL` |
| Reply authorization | Only bootstrap-allowlisted or active-registry chats drive sends; unknown/inactive rejected; a typed/forwarded number can't register (§5); chat-id collisions don't transfer privilege |
| Admin gating | `/unassigned`,`/awaiting` require `is_admin`; no self-grant path; `/admin` HTTP API fail-closed |
| Link-email privacy | An email is **not** identity; GB decides; nothing about a lead/trip/owner is exposed to the guest on any outcome |
| No secrets in logs | During the whole run, confirm no token/key/full phone number appears in any log line (alerter sanitizes; admin masks phones) |
| `DATABASE_URL` isolation | Points at the service's **own** DB, never the CRM's |
| GB mode | `GUIDED_BOOST_MODE=http` active (no fake-client warning in logs) |

Never bake a bot token or API key into a URL, screenshot, or committed file. Rotate
anything exposed (§1).

---

## 12. Troubleshooting, expected results, and results checklist

**Common issues**

| Symptom | Likely cause |
|---|---|
| All GB writes silently missing; boot log warns "FAKE in-memory stub" | `GUIDED_BOOST_MODE` not `http` |
| Boot fails: "GUIDED_BOOST_MODE=http requires a base URL/API key" | base URL or key missing in http mode |
| Telegram route 401 | `X-Telegram-Bot-Api-Secret-Token` ≠ `TELEGRAM_WEBHOOK_SECRET` |
| Telegram agent can't reply | chat not in bootstrap allowlist and not an active registry agent — complete §5 sign-up, or set `TELEGRAM_REPLY_CHAT_IDS` |
| `/unassigned` says "admins only" for the right person | email not in `ADMIN_AGENT_EMAILS` at boot |
| claim/release/link-email/conversations → 403 or 404 | GB key lacks scope, or the endpoint isn't deployed on GB — confirm with David (§3) |
| `/ready` 503 | DB unreachable or migrations not applied |
| Guest gets no card | routing unresolved and no admin fallback configured; or identify still pending |

**Deploy + bring-up commands** (placeholders are set via env/secrets — never inline real values):
```bash
npm ci
npm run build
# Standalone migration run (migrations also run automatically on boot): applies drizzle/0000–0004
DATABASE_URL="postgres://<user>:<pass>@<host>:5432/<db>" npm run db:migrate
npm start
curl -fsS https://<staging-host>/health   # 200 {"status":"ok"} (liveness)
curl -fsS https://<staging-host>/ready     # 200 (DB reachable + migrations applied); 503 if DB down
```

**Results checklist — record the ACTUAL outcome (do not pre-fill).**

| # | Item | Config in place? | Live run done? | Result (PASS/FAIL/blocked) | Notes |
|---|---|---|---|---|---|
| 1 | Host up; `/health` 200; `/ready` 200 | ☐ | ☐ | | |
| 2 | Migration `0004`: 5 routing columns present | ☐ | ☐ | | |
| 3 | `GUIDED_BOOST_MODE=http` active (no fake warning) | ☐ | ☐ | | |
| 4 | `identify` live — parseable response | ☐ | ☐ | | |
| 5 | `agent-link` live — link / not-linked | ☐ | ☐ | | |
| 6 | `relay-messages` live — recorded | ☐ | ☐ | | |
| 7 | `claim` live — 200 win | ☐ | ☐ | | |
| 8 | `claim` live — 409 lost race (two agents) | ☐ | ☐ | | |
| 9 | `release` live — ask → placed | ☐ | ☐ | | |
| 10 | `conversations` live — mine/unassigned/awaiting | ☐ | ☐ | | |
| 11 | `link-email` live — linked / not, nothing leaked | ☐ | ☐ | | |
| 12 | Sign-up (/start + own contact); forged refused | ☐ | ☐ | | |
| 13 | Owner routing; no cross-agent leak | ☐ | ☐ | | |
| 14 | GB-outage fallback to admins (no broadcast) | ☐ | ☐ | | |
| 15 | Admin vs non-admin views | ☐ | ☐ | | |
| 16 | WhatsApp inbound → card | ☐ | ☐ | | |
| 17 | WhatsApp outbound from business number | ☐ | ☐ | | |
| 18 | Status propagation; 24h-window; media | ☐ | ☐ | | |
| 19 | Outbox retry / dead-letter / crash recovery | ☐ | ☐ | | |
| 20 | No secrets/PII in logs; DB isolated | ☐ | ☐ | | |

---

## 13. Honest readiness classification

- **Code:** staging-ready. Dec 21 contract implemented; 406 automated tests + lint + build
  green **against fakes/mocks**.
- **Live Guided Boost:** **NOT verified.** The endpoints added since Phase 1
  (`agent-link`, `relay-messages`, `claim`, `release`, `conversations`, `link-email`, and
  `trips`/`knowledge`/`conversation-facts`) have never run against the real GB. Verifying
  them (§4) is a prerequisite, and must confirm GB has deployed and scoped them.
- **Live transport:** **NOT verified.** WhatsApp/Telegram E2E needs a reachable host and
  real credentials.
- **Production:** **not** until the §12 checklist passes on real providers. Passing
  automated tests is necessary, not sufficient.

**Known gaps to track (non-blocking):** `/admin/conversations` returns a placeholder
assignment state; no backlog/stale-job metrics; the two outbox reliability edges in §10;
reply authorization keeps a static bootstrap allowlist as a floor (by design).
