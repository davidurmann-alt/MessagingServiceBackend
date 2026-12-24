# Messaging Service — Staging & Go-Live Runbook

> **No secrets in this file.** It names environment variables only. Put real values in an
> untracked `.env` (local) or your deployment secret store. Never commit values.

This runbook validates the Dec 21 messaging contract implementation **plus the production
hardening** (worker lanes, timeouts, graceful shutdown, incident handling, operator tooling)
against real Guided Boost (GB), WhatsApp (Meta Cloud API / Twilio), Telegram and PostgreSQL.

**Automated tests vs live validation — read this first.** The suite (519 tests at the time of
writing; run `npx vitest run --maxWorkers=3` on memory-constrained machines) runs against a
**deterministic fake** of GB, **mocked** HTTP (nock) and **PGlite** — an in-process,
single-connection Postgres. It proves our code behaves as the contract (`messaging.md`) and
our design say. It does **not** prove:

- that the live GB returns those shapes (none of `agent-link`, `relay-messages`, `claim`,
  `release`, `conversations`, `link-email` has run against the real GB);
- real Postgres behaviour under concurrency: `FOR UPDATE SKIP LOCKED` across connections,
  `statement_timeout` / connection timeouts, pool exhaustion, and the advisory-locked
  migration path (PGlite skips it entirely);
- provider behaviour (Telegram/Meta/Twilio error codes, rate limits, timeouts);
- process-level fatal-error handling and a deploy under real load.

Those are what §§4–11 are for. **Do not call the service production-ready because the test
suite is green.**

---

## 1. Credential hygiene (do this first)

Any credential pasted into a chat, ticket, email or screenshot is **compromised** and must be
rotated before production:

- **Meta/WhatsApp:** regenerate the access token; **reset the App Secret**.
- **Telegram:** `@BotFather` → `/revoke` → new bot token.
- **Guided Boost:** if the `X-Lead-API-Key` was ever exposed, ask David to rotate it. (A
  rotation mistake is handled safely — jobs pause, see §8 — but rotate anyway.)
- Store values only in the deployment secret store / local `.env`.

---

## 2. Prerequisites and configuration

A real end-to-end test needs:

1. **A reachable staging host** with public HTTPS (Meta and Telegram push webhooks to it).
2. **Its own PostgreSQL database.** Never point `DATABASE_URL` at the CRM/CallScheduler DB.
3. **GB inputs** (base URL, messaging-scoped key, primary agent email) — §3.
4. **Telegram** bot token + webhook secret; **Meta** (or **Twilio**) WhatsApp credentials.
5. **Platform shutdown grace period above 25 s** (`SHUTDOWN_GRACE_MS` default; §7).
6. **Health check pointed at `/ready`** (§7).

### 2a. Environment variables (exact names, from `src/config/env.ts`)

Every variable not marked *required* has a default; **no new variable must be set** to deploy.

**Core**

| Variable | Default | Notes |
|---|---|---|
| `DATABASE_URL` | — | **Required.** The service's own Postgres. Boot fails fast without it. |
| `PORT` | `3000` | |
| `NODE_ENV` | `development` | In `production` the fake-GB warning is logged at error level. |
| `LOG_LEVEL` | `info` | |
| `DEFAULT_BRAND` | `Himalayan Wonders` | |

**Guided Boost**

| Variable | Default | Notes |
|---|---|---|
| `GUIDED_BOOST_MODE` | `fake` | **Set `http` in staging/production.** `fake` writes nothing to GB. |
| `GUIDED_BOOST_BASE_URL` | — | http mode. Fallback: `LEAD_API_BASE_URL`. |
| `GUIDED_BOOST_API_KEY` | — | Sent as `X-Lead-API-Key`. Fallback: `LEAD_API_KEY_MESSAGING`. Never use `LEAD_API_KEY_CALLER`. |
| `GUIDED_BOOST_AGENT_EMAIL` | — | **Set it.** The primary agent's email. Without it the primary agent is identified only by GB discovery; if that fails, their reply cannot be claimed and is **not sent** (they are told; a transient GB blip waits up to `CLAIM_MAX_AGE_MS` first). |

**WhatsApp** — names are `META_…`, not `WHATSAPP_…`.

| Variable | Default | Notes |
|---|---|---|
| `META_WHATSAPP_PHONE_NUMBER_ID`, `META_WHATSAPP_ACCESS_TOKEN` | — | Meta send. |
| `META_APP_SECRET` | — | Webhook HMAC; the Meta route mounts only when set. |
| `META_WEBHOOK_VERIFY_TOKEN` | — | GET verification token (you generate). Never logged (query strings are stripped from request logs). |
| `WHATSAPP_BUSINESS_NUMBER` | — | Display/reference. |
| `WHATSAPP_INBOUND_PROVIDER` / `WHATSAPP_OUTBOUND_PROVIDER` | `meta` / `meta` | `meta` or `twilio`. |
| `TWILIO_AUTH_TOKEN`, `TWILIO_ACCOUNT_SID`, `TWILIO_WHATSAPP_FROM`, `PUBLIC_BASE_URL` | — | Twilio only. The Twilio route needs `TWILIO_AUTH_TOKEN` **and** `PUBLIC_BASE_URL`. |

**Telegram**

| Variable | Default | Notes |
|---|---|---|
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET` | — | The Telegram route mounts only when the secret is set. |
| `TELEGRAM_AGENT_CHAT_ID` | — | Primary agent chat. Also where operator **alerts** go. |
| `TELEGRAM_AGENT_CHAT_IDS` | — | Extra chats that, with `TELEGRAM_AGENT_CHAT_ID`, form the **admin fallback** set (§5). |
| `TELEGRAM_REPLY_CHAT_IDS` | — | **Deprecated; leave unset.** No longer authorizes anyone (boot warning if set). Agents link via sign-up (§4); only the primary admin chat is authorized by the environment. |

**Admin**

| Variable | Default | Notes |
|---|---|---|
| `ADMIN_API_KEY` | — | Mounts the read-only `/admin/*` HTTP API (`X-Admin-Key`, constant-time). Unset ⇒ no admin API. |
| `ADMIN_AGENT_EMAILS` | — | Comma-separated. The admin set is **exactly** {primary agent} ∪ this list, reconciled at boot and every `AGENT_SYNC_INTERVAL_MS`; others lose `is_admin`. Case-insensitive. Revocation happens only when the primary agent's email is known. |
| `AGENT_SYNC_INTERVAL_MS` | `600000` | Roster + admin refresh (revocation without restart). `0` = boot only. |

**Outbox / worker**

| Variable | Default | Notes |
|---|---|---|
| `OUTBOX_MAX_ATTEMPTS` | `8` | Attempts before dead-letter. Deferrals and incident pauses do not consume attempts. |
| `OUTBOX_BACKOFF_BASE_MS` | `1000` | Exponential backoff with jitter, capped at 5 min. |
| `OUTBOX_VISIBILITY_TIMEOUT_MS` | `120000` | A job claimed longer than this is reclaimed (counts as an attempt). |
| `OUTBOX_POLL_INTERVAL_MS` | `1000` | Idle poll; a lane that found work polls again immediately. |
| `OUTBOX_JOB_TIMEOUT_MS` | `60000` | Per-job budget. **Must be below the visibility timeout** — boot rejects it otherwise. |
| `OUTBOX_DELIVERY_CONCURRENCY` | `1` | Delivery lane (keeps message order). |
| `OUTBOX_GB_CONCURRENCY` | `1` | **Do not raise** (see §6). |
| `OUTBOX_INCIDENT_RETRY_MS` | `300000` | Retry interval for jobs paused by a GB/Telegram incident. |
| `RELAY_IDENTIFY_WAIT_MS` | `30000` | How long a brand-new guest's card waits for identify before the admin fallback (§5). |
| `CLAIM_MAX_AGE_MS` | `600000` | How long an agent's reply may wait on GB before the agent is told it was **not** sent. |
| `SHUTDOWN_GRACE_MS` | `25000` | In-flight work allowed to finish on SIGTERM. Keep below the platform's grace period. |
| `DB_STATEMENT_TIMEOUT_MS` | `15000` | Postgres `statement_timeout` (pool). |
| `DB_CONNECTION_TIMEOUT_MS` | `5000` | Connect / wait-for-free-connection timeout. |

---

## 3. Guided Boost configuration

1. `GUIDED_BOOST_MODE=http`, plus `GUIDED_BOOST_BASE_URL`, `GUIDED_BOOST_API_KEY`,
   `GUIDED_BOOST_AGENT_EMAIL`.
2. Confirm with David that the key is the **messaging-scoped** key and that GB's messaging
   migrations are applied on that host (`20261209090000`, `20261216100000`,
   `20261221090000`). If not, GB answers `503 … apply migration … first`; the service treats
   that as an **incident** and pauses (§8) — nothing is lost, but nothing is recorded either.
3. Every call: base `/api/messaging/…`, header `X-Lead-API-Key`, 10 s timeout.

How GB failures are treated (`src/guidedboost/http-client.ts`, `src/outbox/worker.ts`):

| GB answer | Treatment |
|---|---|
| 5xx (except 503), 429, 408, network/timeout | Retry with backoff; dead-letter after `OUTBOX_MAX_ATTEMPTS`. |
| **401**; **403 whose error starts "This key …"**; **503** | **Incident**: the job is paused (retried every `OUTBOX_INCIDENT_RETRY_MS`) **without consuming attempts**; one throttled alert. |
| Other 403 (e.g. claim/release "… is not an agent") | Request-level, not retried: claim/release tell the agent and finish; any other job dead-letters (alerted). |
| 400 | Permanent, not retried: claim tells the agent then dead-letters; release tells the agent and finishes; link-email drops it quietly (the address came from guest text); other jobs dead-letter. |
| claim 409 | Lost race: the agent is told who owns the guest; reply not sent. |
| claim 404 ("call identify first") | Treated as identify pending: waits up to `CLAIM_MAX_AGE_MS`. |
| message-status 404 | Retried (message not recorded yet). |

Reachability-only probe (changes nothing):
```bash
curl -sS -o /dev/null -w "%{http_code}\n" "https://<GUIDED_BOOST_BASE_URL>/"
```

### 3a. GB endpoint verification (live) — NOT yet verified

Use a test number on GB's `INBOUND_QA_NUMBERS` (David adds them).

| Endpoint | How to exercise | Expected (per `messaging.md`) |
|---|---|---|
| `POST identify` | One controlled inbound | 200 with `conversation_id`, `person_id`, `lead.lead_id`, `case`, `routing`, `owner`, `agents` |
| `POST messages` | Automatic after identify | 201 first time; 200 `created:false` on repeat |
| `POST message-status` | WhatsApp delivery receipt | 200; 404 = not recorded yet (retried) |
| `GET agents` | Boot / periodic roster sync | `{ agents: [...] }` with `agent_email`, `chat_id`, `enabled`, `brands` |
| `POST agent-link` | Telegram `/start` + own contact (§4) | `linked:true` + agent, or `linked:false, agent:null` |
| `POST relay-messages` | Every delivered card (non-blocking) | 201 / 200 `created:false`; `recorded:false` for a non-agent chat |
| `POST claim` | Reply to an unassigned card | 200 `claimed:true`; 409 with `why` + `owner` on a lost race; 403 not a brand agent |
| `POST release` | `/release <note>` | 200 `released:false` + `ask`; then 200 `released:true` + `routing`; 400; 409; (GB also returns 403 "is not an agent", undocumented) |
| `GET conversations` | `/mine`, `/unassigned`, `/awaiting` | `{ conversations: [...] }` |
| `POST link-email` | Unrecognised guest sends an email | `linked:true` + owner, or `linked:false, owner:null` — nothing else |

---

## 4. Telegram registration and reply authorization

Register the webhook:
```bash
curl -fsS -X POST "https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/setWebhook" \
  --data-urlencode "url=https://<staging-host>/webhooks/telegram" \
  --data-urlencode "secret_token=<TELEGRAM_WEBHOOK_SECRET>"
```
Primary chat id: after the primary agent messages the bot,
`curl -fsS "https://api.telegram.org/bot<TOKEN>/getUpdates"` → `result[].message.chat.id` →
`TELEGRAM_AGENT_CHAT_ID`.

| Test | Do | Expected |
|---|---|---|
| Sign-up | `/start` (or `/signup`, `/link`) from a new chat | A "share contact" button only |
| Verified link | Share **your own** number | GB `agent-link`; `✅ linked`; registry row |
| Forged contact | Share a forwarded/typed contact | Refused; GB never called |
| Not on roster | Own number GB doesn't approve | `❌ not on the roster`; nothing else |
| No reply target | Write without replying to a card | Only: "Reply to a guest's message card to send a response." — no guest data |
| Any message, unregistered chat | Write anything (not only `/start`) from a private chat that isn't an agent | Only the "share my number" button; no guest or roster data |
| Revocation | Disable an agent in GB; wait ≤ `AGENT_SYNC_INTERVAL_MS` | That chat can no longer drive commands (unless it is the primary admin chat, `TELEGRAM_AGENT_CHAT_ID`) and is offered sign-up again; a removed admin loses `/unassigned` `/awaiting` |

---

## 5. Routing, the identify wait and the admin fallback

A card goes only to the chats GB routed it to (`routing.recipients` via the registry) — never
broadcast. A **known** guest (owner already recorded) is routed immediately, even if GB is down.

For a **brand-new** guest, the card waits for this message's identify
(`src/outbox/handlers/relay-to-telegram.ts`):

- re-checked every **2 s**; waiting **does not consume retry attempts**;
- up to **`RELAY_IDENTIFY_WAIT_MS` (30 s)** counted from the job's creation, but **never from
  before this process started** — so a restart never causes an early fallback;
- **absolute cap: 10 × the window (5 min) from creation** — repeated restarts can't postpone
  the fallback forever;
- if identify has already finished without routing (dead-lettered, or never enqueued), the
  fallback is **immediate**;
- just before falling back, the conversation is re-read; if identify landed meanwhile, the card
  goes to the owner instead;
- the **admin fallback** set is `TELEGRAM_AGENT_CHAT_ID` + `TELEGRAM_AGENT_CHAT_IDS`;
- delivery is isolated per recipient: a blocked/invalid chat is skipped, transient failures
  retry only that chat, nobody receives a card twice; if **no** recipient can receive it, the
  admin fallback is tried, and if that fails the job dead-letters (alerted) — never dropped.

| Test | Do | Expected |
|---|---|---|
| Owner | Inbound from a GB-owned guest | Only the owner's chat |
| Slow identify | New guest while GB is slow (< 30 s) | Card reaches the owner/brand agents, **not** admins |
| GB outage | New guest with GB unreachable | No card for up to ~30 s, then admin fallback; GB records complete on recovery |
| Blocked recipient | One brand agent has blocked the bot | Others still get the card |
| No cross-agent leak | Second agent checks their chat | Only own + unassigned guests of their brands |

---

## 6. Worker lanes and Guided Boost concurrency

The outbox is processed by **two lanes** (`src/outbox/lanes.ts`), each its own worker:

- **delivery**: `process_inbound_whatsapp`, `handle_whatsapp_status`, `relay_to_telegram`,
  `telegram_enrich`, `telegram_notify`, `wa_send_outbound` — never waits behind GB calls;
- **guided_boost**: every other type (`gb_*`).

Each lane claims only as many jobs as it can start, so a claimed job never waits out its
visibility timeout. Replies to one guest are kept in the order written (a send waits for an
earlier unfinished claim/send for the same guest, without consuming attempts).

**`OUTBOX_GB_CONCURRENCY` must stay 1.** GB's identify is check-then-insert with no lock and no
unique person/lead per phone: two concurrent identifies for a brand-new guest (two quick
messages) create **duplicate persons and Phone Leads in the CRM**. Raise it only after identify
is serialized per guest in this service or made race-safe in GB.

---

## 7. Health, readiness, shutdown and the database

**Endpoints**
- `GET /health` — liveness; always 200 `{"status":"ok"}`.
- `GET /ready` — 200 only if `select 1` succeeds **and** every worker lane is running and has
  made progress within `OUTBOX_JOB_TIMEOUT_MS + max(3 × poll, 15 s) + 5 s` (80 s by default);
  otherwise 503 `not_ready`. The check itself times out at 1.5 s. **Point the platform health
  check at `/ready`**: a stuck lane then gets the instance restarted instead of silently
  halting delivery.

**Graceful shutdown** (SIGTERM/SIGINT): stop HTTP → lanes stop claiming, finish in-flight jobs
within `SHUTDOWN_GRACE_MS`, and immediately hand claimed-but-unstarted jobs back to pending →
close the DB **only if** everything drained (otherwise it is left open until exit, so a just-sent
WhatsApp message can still be recorded as sent). A fatal process error (`uncaughtException` /
`unhandledRejection`) logs, runs the same sequence, and exits 1 (hard stop after grace + 5 s).

**Database** (`src/db/client.ts`): pool max 10; connect/wait 5 s; `statement_timeout` 15 s;
client-side query timeout 20 s; idle-in-transaction 30 s; `application_name =
messaging-service`; idle-client errors are logged (they no longer crash the process).
**Migrations** run at boot on one dedicated connection holding Postgres advisory lock
`7412902001`, with `statement_timeout = 0` on that connection only — instances booting together
migrate one at a time.

Bring-up:
```bash
npm ci
npm run build
DATABASE_URL="postgres://<user>:<pass>@<host>:5432/<db>" npm run db:migrate   # optional: boot also migrates
npm start
curl -fsS https://<staging-host>/health
curl -fsS https://<staging-host>/ready
```

---

## 8. Operator tooling

### `GET /admin/outbox`
Mounted only when `ADMIN_API_KEY` is set; requires `X-Admin-Key: <ADMIN_API_KEY>` (401 otherwise).
```bash
curl -fsS -H "X-Admin-Key: <ADMIN_API_KEY>" https://<staging-host>/admin/outbox
```
Returns: `workers` (per-lane heartbeat/health), `counts` (by type × state, excluding
succeeded), `pendingDue`, `oldestPendingAgeMs`, `staleInProgress` (claimed past the visibility
timeout), `deadByType`, `recentFailures` (up to 20; `lastError` truncated to 300 chars with
phone numbers and the personal part of email addresses redacted). **Never payloads.** Also:
`GET /admin/agents`, `GET /admin/conversations` (phones masked to last 4; real owner and
assignment state; `assignmentState: null` = not identified yet).

Use it for: a growing `oldestPendingAgeMs` (backlog), any `staleInProgress` (crashed/hung
work), `deadByType` after an alert, and `workers[].healthy` when `/ready` fails.

**Alerts** go to the primary agent chat. Dead-letters are throttled to one alert per job type
per 10 minutes, incidents to one per incident kind per 10 minutes; a later alert reports how
many were suppressed.

### Requeue dead jobs — `npm run outbox:requeue`
Dry-run by default; nothing changes without `--apply`.
```bash
npm run outbox:requeue -- --type gb_record_inbound                       # preview
npm run outbox:requeue -- --type gb_record_inbound --apply               # requeue (resets attempts)
npm run outbox:requeue -- --since 2026-12-22T00:00:00Z --apply           # sweep since a time
npm run outbox:requeue -- --id <uuid> --id <uuid> --apply                # specific jobs
```
- `--apply` **requires a scope** (`--type`, `--since` or `--id`); `--limit` defaults to 500.
- A requeue **without `--type` and without `--id` excludes** `wa_send_outbound`, `gb_claim`
  and `telegram_notify` — requeuing those can send a guest an old reply or agents stale
  notices. Include one only by naming it with `--type` (or `--id`), deliberately.
- Typical use: after a revoked/rotated GB key is fixed, requeue `gb_*` types dead-lettered
  during the incident (incident jobs normally pause rather than dead-letter).

### Prune old succeeded jobs — `npm run outbox:prune`
```bash
npm run outbox:prune -- --older-than-days 30            # preview
npm run outbox:prune -- --older-than-days 30 --apply    # delete (default --limit 10000)
```
Deletes **succeeded** jobs only (never pending, in-progress or dead). `--older-than-days` (≥ 1)
is mandatory.

---

## 9. Claim, takeover, release

A reply reaches the guest **only after a won claim** (contract: "relay only on 200").

| Test | Do | Expected |
|---|---|---|
| Claim | Reply to an unassigned card | Claimed, forwarded from the business number; every other agent who got the card: "✅ (owner) has this guest now — no need to reply" |
| Lost race | Two agents reply at once | One sends; the other: "🔒 (owner's name) has this guest — your reply was not sent" |
| Unidentified chat | Reply from a chat that isn't a registered agent | Not sent; offered the "share my number" button to link |
| GB down during reply | Reply while GB is unreachable | Waits; after `CLAIM_MAX_AGE_MS` told "NOT sent — please send it again" (no late send) |
| Takeover | `/take <reason>` | Ownership moves; previous owner notified by GB; no text forwarded |
| Release | `/release <note>` (note ≥ 3 chars) | GB `ask` → answer → `released:true`; confirmation + one handover per recipient, each a durable job. A recipient claims the guest by **replying to the handover** |
| Unanswered (cases 4–5) | Leave a booked/live guest's message unanswered past `routing.unanswered.after_minutes` | The `tell` people (David, Pablo) get ONE "⏰ … is unanswered" line with first name, owner and CRM link; none if the owner replied |
| Travelling guest | Message from a guest GB marks `travelling_now` | Card goes at once to `routing.urgent.recipients` (owner, David, Pablo) as well; never to every agent |
| Relay log | Any of the above | Every bot↔agent line (cards, replies, claim/release notices, questions, commands, alerts, sign-up) appears on the CRM relay page under GB's conversation id |
| Release guards | Note < 3 chars; release by a non-owner | Prompt for a note; GB 409 → "not the owner" |
| Blocked handover | New owner has blocked the bot | Release stands; that handover dead-letters (visible in `/admin/outbox`, alerted) |

---

## 10. WhatsApp

Meta: callback `https://<staging-host>/webhooks/whatsapp`, verify token
`META_WEBHOOK_VERIFY_TOKEN`, subscribe to `messages`. Twilio: `TWILIO_AUTH_TOKEN` +
`PUBLIC_BASE_URL` (+ outbound vars).

| Test | Do | Expected |
|---|---|---|
| Inbound | Test handset → business number | Persisted once; recorded in GB; card relayed (§5) |
| Outbound | Reply to the card | Guest receives it from the business number; recorded in GB |
| Ordering | Agent sends two quick replies | Guest receives them in order |
| Long message | Guest sends > 4,000 chars | Card delivered, guest text trimmed with "… [truncated: N more characters]"; full text kept in DB/GB |
| 24 h window | Reply after 24 h | Not sent; the **replying** agent gets "⛔ Reply not sent" |
| Permanent send failure | Reply to an invalid recipient (4xx) | Not retried; the **replying** agent is told with the provider's reason |
| Status / media / dedup / provider isolation | As before | Statuses propagate; media referenced; duplicates collapsed; only the selected inbound provider ingests |

---

## 11. Failure-injection and infrastructure tests (staging only)

Never against production. Record results in §12.

**Guided Boost**
| Scenario | How | Expected |
|---|---|---|
| Key revoked | Use a wrong `GUIDED_BOOST_API_KEY`, send traffic | GB jobs **pause** (attempts unchanged in `/admin/outbox`); **one** `guided_boost_auth` alert per 10 min; cards still relayed (known guests to owner, new guests after the 30 s wait to admins). Restore the key → jobs complete within `OUTBOX_INCIDENT_RETRY_MS`. |
| GB outage | Block GB from the host | As above (network errors retry with backoff; dead-letters after 8 attempts are requeue-able §8) |
| GB not migrated | (if a GB staging copy exists) | `guided_boost_unavailable` incident; pause, not loss |

**Telegram**
| Scenario | How | Expected |
|---|---|---|
| Blocked recipient | An agent blocks the bot | Their cards skipped; others delivered; no retry storm |
| Rate limit | Burst many cards | 429 retried after Telegram's `retry_after` |
| Bad bot token | Wrong `TELEGRAM_BOT_TOKEN` | `telegram_auth` incident: Telegram jobs pause; alerts cannot be delivered either (check logs) |

**WhatsApp**: invalid recipient (permanent 4xx) and an expired window — the replying agent is
notified, nothing is retried.

**Deploy / restart under load**
1. Generate steady inbound traffic (test handsets) and agent replies.
2. Redeploy (SIGTERM). Expect: no `staleInProgress` afterwards, no duplicate WhatsApp sends
   or cards, unstarted jobs resumed promptly (not after 120 s), `/ready` 200 on the new instance.
3. Kill the process hard (no SIGTERM) mid-traffic. Expect: claimed jobs reclaimed after
   `OUTBOX_VISIBILITY_TIMEOUT_MS`, with attempts incremented and `last_error` noting the reclaim.
   A WhatsApp send in flight at the kill **may be sent twice** (at-least-once — §13).

**Real PostgreSQL** (none of this is covered by the automated suite)
| Test | How | Expected |
|---|---|---|
| `SKIP LOCKED` across instances | Run two instances against one DB under traffic | No job processed twice; `select type, count(*) from outbox group by 1` consistent; no duplicate cards/sends |
| Statement timeout | From `psql`: `begin; lock table outbox in access exclusive mode;` — hold > 90 s, then `rollback;` | Claims error after ~15 s; lanes stop making progress; `/ready` → 503 within ~80 s; recovery after `rollback`. Inbound webhooks also fail during the lock (they write to `outbox`) and are retried by Meta/Telegram — run this with test traffic only. |
| Connection timeout | Make the DB unreachable briefly | Boot/claims fail within ~5 s rather than hanging; idle-client errors logged, process survives |
| Advisory-locked migration | From `psql`: `select pg_advisory_lock(7412902001);` then start an instance; later `select pg_advisory_unlock(7412902001);` | The instance waits at boot until unlock, then migrates/continues |
| Concurrent boot | Start two instances at once on a fresh DB | One migrates, the other waits then finds nothing to do; both healthy |
| Pool contention | Under load: `select count(*) from pg_stat_activity where application_name = 'messaging-service';` | ≤ 10 per instance; no connection-timeout errors at normal load |

---

## 12. Troubleshooting and results checklist

| Symptom | Likely cause |
|---|---|
| Boot log: "Guided Boost client is the FAKE in-memory stub" | `GUIDED_BOOST_MODE` not `http` |
| Boot fails: "OUTBOX_JOB_TIMEOUT_MS … must be below OUTBOX_VISIBILITY_TIMEOUT_MS" | Fix the two values |
| Repeated `guided_boost_auth` / `guided_boost_scope` alerts | Wrong or under-scoped GB key (§3) |
| `guided_boost_unavailable` alerts | GB down or its messaging migrations not applied |
| New guests' cards arrive at admins after ~30 s | GB identify slow/unavailable (expected fallback) |
| Agent: "Your reply was NOT sent — couldn't identify you" | Chat is not a registry agent / primary; or `GUIDED_BOOST_AGENT_EMAIL` unset and discovery failing |
| `/unassigned` "admins only" for an admin | Not in {primary} ∪ `ADMIN_AGENT_EMAILS` (applies within `AGENT_SYNC_INTERVAL_MS`) |
| `/ready` 503 with DB fine | A lane is stuck — check `/admin/outbox` `workers` and `staleInProgress` |
| Dead jobs after an incident | Fix the cause, then requeue by `--type` (§8) |

| # | Item | Done? | Result | Notes |
|---|---|---|---|---|
| 1 | `/health` 200, `/ready` 200, migrations applied | ☐ | | |
| 2 | `GUIDED_BOOST_MODE=http` (no fake warning) | ☐ | | |
| 3 | Each GB endpoint in §3a observed live | ☐ | | |
| 4 | Sign-up, forged contact refused, revocation (§4) | ☐ | | |
| 5 | Owner routing, slow identify, outage fallback, blocked recipient (§5) | ☐ | | |
| 6 | Claim/race/takeover/release incl. blocked handover (§9) | ☐ | | |
| 7 | WhatsApp in/out, ordering, long message, 24 h, 4xx (§10) | ☐ | | |
| 8 | GB key revoked / outage incident + requeue (§11, §8) | ☐ | | |
| 9 | Telegram blocked / 429 / bad token (§11) | ☐ | | |
| 10 | Deploy under load + hard kill (§11) | ☐ | | |
| 11 | Real Postgres tests (§11) | ☐ | | |
| 12 | `/admin/outbox` reviewed; no secrets/PII in logs; DB isolated | ☐ | | |

---

## 13. Readiness and known limitations

**Not production-ready until §12 passes on real infrastructure.**

Known limitations (accepted unless noted):
- **At-least-once delivery.** WhatsApp/Telegram accept no idempotency key: a crash or
  timeout after the provider accepted a message but before it was recorded can resend that one
  message. Duplicates inside the service (webhooks, jobs) are prevented.
- **Timed-out handlers are not cancelled.** A retry is delayed by at least one job budget;
  handlers are idempotent.
- **Multi-instance ownership race.** All ownership writers run one at a time in the GB lane
  of an instance, but two instances (or a deploy overlap) can still interleave an identify
  result with a claim; GB stays authoritative and the next identify corrects it.
- **Raw inbound PII retention.** `inbound_events.raw_post` keeps full webhook bodies (phones,
  text, names) indefinitely — **a retention policy must be decided before production**.
- **Conversation / relay / message retention.** No automatic cleanup (only `outbox:prune` for
  succeeded jobs).
- **Rate limiting** is reactive (Telegram `retry_after`, provider 429 retries); no proactive
  throttling. A burst of new guests during a GB outage also means many 2 s identify re-checks
  in the delivery lane.
- **GB-dependent classification.** Key-scope incidents are detected by GB's "This key …"
  wording; if GB rewords it, those jobs dead-letter (visible, requeue-able) instead of pausing.
