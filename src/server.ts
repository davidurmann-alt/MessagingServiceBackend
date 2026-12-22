import { sql } from 'drizzle-orm';
import { loadConfig, type AppConfig } from './config/env.js';
import { createLogger } from './logging/logger.js';
import { buildApp } from './http/app.js';
import { getDb } from './db/client.js';
import { runMigrations } from './db/migrate.js';
import { ConversationsRepo } from './db/conversations.repo.js';
import { TelegramRelaysRepo } from './db/telegram-relays.repo.js';
import { InboundEventsRepo } from './db/inbound-events.repo.js';
import { AgentsRepo } from './db/agents.repo.js';
import { syncAgentsFromGuidedBoost } from './usecases/sync-agents.js';
import { createShutdown } from './lifecycle/shutdown.js';
import { OutboxRepo } from './outbox/repo.js';
import { HandlerRegistry } from './outbox/registry.js';
import { OutboxWorker } from './outbox/worker.js';
import { TelegramAlerter } from './alerting/telegram-alerter.js';
import { TelegramProvider } from './providers/telegram/provider.js';
import { WhatsAppCloudProvider } from './providers/whatsapp/provider.js';
import { TwilioWhatsAppProvider } from './providers/whatsapp-twilio/provider.js';
import { TwilioWhatsAppSender } from './providers/whatsapp-twilio/sender.js';
import type { WaSender } from './outbox/handlers/wa-send-outbound.js';
import { AgentIdentityResolver, resolveEffectiveChatId } from './guidedboost/agent-identity.js';
import { createGuidedBoostClient } from './guidedboost/index.js';
import { registerInboundPipeline, registerOutboundPipeline } from './outbox/handlers/index.js';

/** Parse a comma-separated chat-id list; trims, drops empties. */
function parseChatIds(csv: string | undefined): string[] {
  return csv ? csv.split(',').map((s) => s.trim()).filter((s) => s !== '') : [];
}

/** Order-preserving de-duplication; drops empties. */
function dedupeChatIds(ids: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) {
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

async function main(): Promise<void> {
  let config: AppConfig;
  try {
    config = loadConfig(process.env);
  } catch (err) {
    // Config is invalid, so the validated LOG_LEVEL is unavailable; log at default level.
    createLogger('info').fatal((err as Error).message);
    process.exit(1);
  }
  const logger = createLogger(config.LOG_LEVEL);
  const handle = await getDb(config);
  await runMigrations(handle);
  const telegram = config.TELEGRAM_BOT_TOKEN
    ? new TelegramProvider({
        botToken: config.TELEGRAM_BOT_TOKEN,
        webhookSecret: config.TELEGRAM_WEBHOOK_SECRET ?? '',
      })
    : undefined;
  const gb = createGuidedBoostClient(config, logger);
  const identity = new AgentIdentityResolver({ gb, brand: config.DEFAULT_BRAND, logger });
  // Local TELEGRAM_AGENT_CHAT_ID is authoritative; discovery is best-effort and never fails boot.
  const effectiveChatId = await resolveEffectiveChatId({
    configured: config.TELEGRAM_AGENT_CHAT_ID,
    gbMode: config.GUIDED_BOOST_MODE,
    resolver: identity,
    logger,
  });
  const outboxRepo = new OutboxRepo(handle.db, config.OUTBOX_VISIBILITY_TIMEOUT_MS);

  // M0: agent registry. Best-effort bootstrap — sync the GB roster, backfill the configured (David)
  // agent, and flag admins. Never fatal: a GB outage leaves the registry untouched and boot continues.
  const agentsRepo = new AgentsRepo(handle.db, logger);
  try {
    const syncRes = await syncAgentsFromGuidedBoost({ gb, agents: agentsRepo, brand: config.DEFAULT_BRAND, logger });
    const primaryEmail = config.GUIDED_BOOST_AGENT_EMAIL ?? (await identity.getAgentEmail().catch(() => undefined));
    if (primaryEmail && effectiveChatId) {
      // Reclaim David's configured identity ONLY when a successful roster pull did not list him. If GB
      // returned him (enabled OR disabled), the sync already wrote the correct active state and we must
      // respect an explicit enabled:false rather than force him back on. A failed/empty pull (ok:false
      // or absent) leaves his existing row untouched here; a brand-new row is always created active.
      const absentFromRoster = syncRes.ok && !syncRes.seenEmails.includes(primaryEmail);
      await agentsRepo.ensureConfiguredAgent({
        agentEmail: primaryEmail,
        telegramChatId: effectiveChatId,
        isAdmin: true,
        reactivate: absentFromRoster,
      });
    }
    const adminEmails = dedupeChatIds([
      ...(primaryEmail ? [primaryEmail] : []),
      ...parseChatIds(config.ADMIN_AGENT_EMAILS),
    ]);
    if (adminEmails.length) await agentsRepo.setAdmins(adminEmails);
  } catch (err) {
    logger.warn({ err: (err as Error).message }, 'agent registry bootstrap failed (non-fatal)');
  }

  const app = buildApp({
    logger,
    // Only expose the webhook when an app secret is configured (never verify against an empty secret).
    whatsappProvider: config.META_APP_SECRET
      ? new WhatsAppCloudProvider({
          phoneNumberId: config.META_WHATSAPP_PHONE_NUMBER_ID ?? '',
          accessToken: config.META_WHATSAPP_ACCESS_TOKEN ?? '',
          appSecret: config.META_APP_SECRET,
          verifyToken: config.META_WEBHOOK_VERIFY_TOKEN ?? '',
          defaultBrand: config.DEFAULT_BRAND,
        })
      : undefined,
    // Twilio-hosted WhatsApp inbound: separate endpoint, registered only when the auth token AND the
    // public base URL (for signature validation behind the proxy) are both configured. Fail-closed.
    twilioWhatsappProvider:
      config.TWILIO_AUTH_TOKEN && config.PUBLIC_BASE_URL
        ? new TwilioWhatsAppProvider({
            authToken: config.TWILIO_AUTH_TOKEN,
            defaultBrand: config.DEFAULT_BRAND,
          })
        : undefined,
    // Which provider processes inbound messages. The non-selected provider's route quiet-acks (200)
    // without creating events/jobs, so the same message is never ingested twice. Default 'meta'.
    inboundProvider: config.WHATSAPP_INBOUND_PROVIDER,
    publicBaseUrl: config.PUBLIC_BASE_URL,
    db: handle.db,
    inboundEventsRepo: new InboundEventsRepo(handle.db),
    outboxRepo,
    // Only expose the webhook when the secret is configured (verifySecret rejects an empty one anyway).
    telegramProvider: config.TELEGRAM_WEBHOOK_SECRET ? telegram : undefined,
    conversationsRepo: new ConversationsRepo(handle.db),
    telegramRelaysRepo: new TelegramRelaysRepo(handle.db),
    // Read-only admin API: mounts only when ADMIN_API_KEY is set (fail-closed).
    agentsRepo,
    adminApiKey: config.ADMIN_API_KEY,
    // Guided Boost client — enables Telegram agent sign-up (agent-link) and the `/mine` command.
    gb,
    ...(config.GUIDED_BOOST_AGENT_EMAIL ? { agentEmail: config.GUIDED_BOOST_AGENT_EMAIL } : {}),
    agentChatId: effectiveChatId,
    // Reply-authorized set: the primary agent ALWAYS plus any opt-in TELEGRAM_REPLY_CHAT_IDS. Unset =>
    // just the primary agent (receive-only for everyone else). Extra repliers are not attributed to David.
    replyChatIds: dedupeChatIds([effectiveChatId ?? '', ...parseChatIds(config.TELEGRAM_REPLY_CHAT_IDS)]),
    checkReady: async () => {
      await handle.db.execute(sql`select 1`);
      return true;
    },
  });
  if (!config.META_APP_SECRET) {
    app.log.warn('META_APP_SECRET not set: /webhooks/whatsapp is NOT registered');
  }
  if (config.TWILIO_AUTH_TOKEN && !config.PUBLIC_BASE_URL) {
    app.log.warn(
      'TWILIO_AUTH_TOKEN set but PUBLIC_BASE_URL missing: /webhooks/twilio/whatsapp is NOT registered (cannot validate signatures)',
    );
  }
  // Unknown types dead-letter, so every live job type needs a handler registered here.
  const registry = new HandlerRegistry();
  const notConfigured = async (): Promise<never> => {
    throw new Error('telegram not configured (TELEGRAM_BOT_TOKEN / TELEGRAM_AGENT_CHAT_ID)');
  };
  // An unset agent chat id must fail like "not configured", never send to an empty chat.
  const agentChatId = effectiveChatId;
  // Relay recipient set (fan-out, who RECEIVES cards): the agent chat ALWAYS included, plus any extra
  // chats from TELEGRAM_AGENT_CHAT_IDS. Who may REPLY is a separate set (replyChatIds, built above from
  // TELEGRAM_REPLY_CHAT_IDS) — receiving a card does not by itself authorize replying.
  const relayChatIds = dedupeChatIds([agentChatId ?? '', ...parseChatIds(config.TELEGRAM_AGENT_CHAT_IDS)]);
  const telegramReady = telegram && relayChatIds.length > 0 ? telegram : undefined;
  const pipelineDeps = {
    db: handle.db,
    outbox: outboxRepo,
    logger,
    gb,
    telegram: telegramReady ?? { send: notConfigured, editMessage: notConfigured },
    agentChatId: agentChatId ?? '',
    relayChatIds,
    // Registry resolves routing.recipients (agent emails) to private chats for owner-based routing.
    agents: agentsRepo,
  };
  // Outbound provider selection. Default 'meta' preserves existing behavior; 'twilio' routes sends
  // through the Twilio REST sender with an explicit From address (no Messaging Service SID). The
  // outbox, idempotency, retry/dead-letter, and GB recording are unchanged either way.
  let outboundWhatsapp: WaSender;
  if (config.WHATSAPP_OUTBOUND_PROVIDER === 'twilio') {
    if (!config.TWILIO_ACCOUNT_SID || !config.TWILIO_AUTH_TOKEN || !config.TWILIO_WHATSAPP_FROM) {
      throw new Error(
        'WHATSAPP_OUTBOUND_PROVIDER=twilio requires TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and TWILIO_WHATSAPP_FROM',
      );
    }
    outboundWhatsapp = new TwilioWhatsAppSender({
      accountSid: config.TWILIO_ACCOUNT_SID,
      authToken: config.TWILIO_AUTH_TOKEN,
      from: config.TWILIO_WHATSAPP_FROM,
      ...(config.PUBLIC_BASE_URL
        ? { statusCallback: `${config.PUBLIC_BASE_URL.replace(/\/+$/, '')}/webhooks/twilio/whatsapp/status` }
        : {}),
    });
  } else {
    outboundWhatsapp = new WhatsAppCloudProvider({
      phoneNumberId: config.META_WHATSAPP_PHONE_NUMBER_ID ?? '',
      accessToken: config.META_WHATSAPP_ACCESS_TOKEN ?? '',
      appSecret: config.META_APP_SECRET ?? '',
      verifyToken: config.META_WEBHOOK_VERIFY_TOKEN ?? '',
      defaultBrand: config.DEFAULT_BRAND,
    });
  }
  logger.info(
    { inboundProvider: config.WHATSAPP_INBOUND_PROVIDER, outboundProvider: config.WHATSAPP_OUTBOUND_PROVIDER },
    'whatsapp provider selection',
  );
  registerInboundPipeline(registry, pipelineDeps);
  registerOutboundPipeline(registry, {
    ...pipelineDeps,
    agentEmail: config.GUIDED_BOOST_AGENT_EMAIL,
    resolveAgentEmail: () => identity.getAgentEmail(),
    // M1: resolve the replying agent's email from the registry for correct per-agent attribution.
    agents: agentsRepo,
    whatsapp: outboundWhatsapp,
  });
  const worker = new OutboxWorker({
    repo: outboxRepo,
    registry,
    alerter: new TelegramAlerter(telegram, effectiveChatId, logger),
    logger,
    maxAttempts: config.OUTBOX_MAX_ATTEMPTS,
    backoffBaseMs: config.OUTBOX_BACKOFF_BASE_MS,
    pollIntervalMs: config.OUTBOX_POLL_INTERVAL_MS,
  });
  worker.start();
  // Single deterministic sequence: stop HTTP, drain the worker, close the DB.
  const shutdown = createShutdown({ app, worker, db: handle, logger });
  for (const sig of ['SIGTERM', 'SIGINT'] as const) {
    process.once(sig, () => {
      void shutdown().then(() => process.exit(0));
    });
  }
  await app.listen({ port: config.PORT, host: '0.0.0.0' });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
