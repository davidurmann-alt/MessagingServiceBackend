import { z } from 'zod';

const optionalStr = z.preprocess(
  (v) => (v === '' ? undefined : v),
  z.string().min(1).optional(),
);

export const envSchema = z.object({
  DATABASE_URL: z.string().min(1),
  PORT: z.coerce.number().int().positive().default(3000),
  NODE_ENV: z.string().default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  META_WHATSAPP_PHONE_NUMBER_ID: optionalStr,
  META_WHATSAPP_ACCESS_TOKEN: optionalStr,
  META_APP_SECRET: optionalStr,
  META_WEBHOOK_VERIFY_TOKEN: optionalStr,
  WHATSAPP_BUSINESS_NUMBER: optionalStr,

  // Twilio-hosted WhatsApp inbound (separate /webhooks/twilio/whatsapp endpoint; does not affect the
  // Meta endpoint or outbound sending). The route registers only when BOTH of these are set.
  // TWILIO_AUTH_TOKEN validates X-Twilio-Signature (fail-closed when missing).
  TWILIO_AUTH_TOKEN: optionalStr,
  // External origin Twilio signs against, e.g. https://messagingservice.onrender.com (no trailing
  // slash, no path). Used instead of untrusted forwarded headers to reconstruct the exact signed URL,
  // and to build the outbound status-callback URL.
  PUBLIC_BASE_URL: optionalStr,

  // Selects which provider PROCESSES inbound WhatsApp messages. Default 'meta' preserves existing
  // behavior. When 'twilio', only the Twilio inbound route processes messages and the Meta inbound
  // route quiet-acks (validates its signature, returns 200, but creates no events/messages/outbox
  // jobs); when 'meta', the Twilio inbound route quiet-acks the same way. This prevents the same
  // physical message being ingested by both providers (duplicate Telegram relays). Does NOT affect the
  // Twilio outbound status-callback route, which stays active whenever Twilio is configured.
  WHATSAPP_INBOUND_PROVIDER: z.enum(['meta', 'twilio']).default('meta'),

  // Twilio WhatsApp OUTBOUND (optional). Selects which provider the outbound worker sends through.
  // Default 'meta' preserves existing behavior; set 'twilio' to send via the Twilio sender.
  WHATSAPP_OUTBOUND_PROVIDER: z.enum(['meta', 'twilio']).default('meta'),
  // Twilio Account SID (public identifier); required for the REST client when provider=twilio.
  TWILIO_ACCOUNT_SID: optionalStr,
  // Explicit Twilio WhatsApp sender address, e.g. whatsapp:+17853775983 (no Messaging Service SID).
  // Required when provider=twilio. Reuses TWILIO_AUTH_TOKEN as the REST credential.
  TWILIO_WHATSAPP_FROM: optionalStr,

  TELEGRAM_BOT_TOKEN: optionalStr,
  TELEGRAM_AGENT_CHAT_ID: optionalStr,
  // Optional comma-separated list of ADDITIONAL receive-only relay recipients. The authorized agent
  // (TELEGRAM_AGENT_CHAT_ID / GB-discovered) is always included.
  TELEGRAM_AGENT_CHAT_IDS: optionalStr,
  // TEMPORARY/opt-in: comma-separated chats additionally authorized to REPLY (drive WhatsApp sends).
  // The primary agent (TELEGRAM_AGENT_CHAT_ID / GB-discovered) is always authorized regardless. Unset =>
  // only the primary agent can reply. Replies from these extra chats are recorded in GB WITHOUT the
  // primary agent's email (they are not attributed to David). Remove the var to restore receive-only.
  TELEGRAM_REPLY_CHAT_IDS: optionalStr,
  TELEGRAM_WEBHOOK_SECRET: optionalStr,

  GUIDED_BOOST_MODE: z.enum(['fake', 'http']).default('fake'),
  GUIDED_BOOST_BASE_URL: optionalStr,
  GUIDED_BOOST_API_KEY: optionalStr,
  GUIDED_BOOST_AGENT_EMAIL: optionalStr,
  // Deployment-provided fallbacks (shared CallScheduler/GB host + the messaging-scoped key only).
  LEAD_API_BASE_URL: optionalStr,
  LEAD_API_KEY_MESSAGING: optionalStr,

  // Read-only admin API (agents + conversations). The /admin routes mount ONLY when this is set
  // (fail-closed); requests authenticate with a constant-time X-Admin-Key check. Unset => no admin surface.
  ADMIN_API_KEY: optionalStr,
  // Optional comma-separated agent emails granted is_admin in the registry (default: the primary agent).
  ADMIN_AGENT_EMAILS: optionalStr,

  DEFAULT_BRAND: z.string().min(1).default('Himalayan Wonders'),

  OUTBOX_MAX_ATTEMPTS: z.coerce.number().int().positive().default(8),
  OUTBOX_BACKOFF_BASE_MS: z.coerce.number().int().positive().default(1000),
  OUTBOX_VISIBILITY_TIMEOUT_MS: z.coerce.number().int().positive().default(120000),
  OUTBOX_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(1000),
  // Per-job budget; must stay below the visibility timeout (enforced below).
  OUTBOX_JOB_TIMEOUT_MS: z.coerce.number().int().positive().default(60000),
  // Lanes: guest delivery (inbound processing, relay cards, notices, WhatsApp sends) never waits behind
  // Guided Boost calls. Delivery stays sequential by default to preserve message order.
  OUTBOX_DELIVERY_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(1),
  // Guided Boost calls run ONE AT A TIME by default. GB's identify is check-then-insert (no lock, no
  // unique person/lead per phone), so two concurrent identifies for a brand-new guest (two quick
  // messages) create duplicate persons and Phone Leads in the CRM. Do not raise this until identify is
  // serialized per guest here, or made race-safe in Guided Boost. Lane isolation does not depend on it.
  OUTBOX_GB_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(1),
  // Retry interval for jobs paused by an operational incident (revoked GB key, GB not ready).
  OUTBOX_INCIDENT_RETRY_MS: z.coerce.number().int().positive().default(300000),
  // How long a brand-new guest's card waits for identify (owner/brand routing) before the admin
  // fallback. Time-based, counted from the job's creation (floored at process start).
  RELAY_IDENTIFY_WAIT_MS: z.coerce.number().int().positive().default(30000),
  // How long an agent's reply may wait on Guided Boost before the agent is told it was NOT sent.
  CLAIM_MAX_AGE_MS: z.coerce.number().int().positive().default(600000),
  // Agent roster + admin set refresh (revocation without restart). 0 disables the timer (boot only).
  AGENT_SYNC_INTERVAL_MS: z.coerce.number().int().min(0).default(600000),
  // Time allowed for in-flight jobs to finish on SIGTERM (keep below the platform's grace period).
  SHUTDOWN_GRACE_MS: z.coerce.number().int().positive().default(25000),
  // Postgres safety caps.
  DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().positive().default(15000),
  DB_CONNECTION_TIMEOUT_MS: z.coerce.number().int().positive().default(5000),
}).superRefine((c, ctx) => {
  if (c.OUTBOX_JOB_TIMEOUT_MS >= c.OUTBOX_VISIBILITY_TIMEOUT_MS) {
    ctx.addIssue({
      code: 'custom',
      path: ['OUTBOX_JOB_TIMEOUT_MS'],
      message: 'must be below OUTBOX_VISIBILITY_TIMEOUT_MS, or a slow job is reclaimed and run twice concurrently',
    });
  }
});

export type AppConfig = z.infer<typeof envSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    const details = result.error.issues
      .map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${details}`);
  }
  return result.data;
}
