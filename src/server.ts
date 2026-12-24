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
import { refreshAgentRegistry } from './usecases/refresh-registry.js';
import { AlertThrottle } from './alerting/throttle.js';
import { DELIVERY_LANE, GB_LANE } from './outbox/lanes.js';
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
import { enqueueRelayLog } from './outbox/handlers/gb-relay-log.js';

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
  const handle = await getDb(config, {
    statementTimeoutMs: config.DB_STATEMENT_TIMEOUT_MS,
    connectionTimeoutMs: config.DB_CONNECTION_TIMEOUT_MS,
    // An idle client dropped by a failover: pg discards it; log only (message, no connection string).
    onPoolError: (err) => logger.warn({ event: 'db_pool_idle_client_error', err: err.message }, 'postgres idle client error (client discarded)'),
  });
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

  // Agent registry: sync the GB roster, backfill the configured primary agent, reconcile the admin set.
  // Runs at boot and then on a timer so a disabled agent or a removed admin loses access without a
  // restart. Never fatal: a GB outage leaves the registry untouched and boot continues.
  const agentsRepo = new AgentsRepo(handle.db, logger);
  const refreshRegistry = () =>
    refreshAgentRegistry({
      gb,
      agents: agentsRepo,
      brand: config.DEFAULT_BRAND,
      logger,
      ...(config.GUIDED_BOOST_AGENT_EMAIL ? { configuredPrimaryEmail: config.GUIDED_BOOST_AGENT_EMAIL } : {}),
      discoverPrimaryEmail: () => identity.getAgentEmail(),
      ...(effectiveChatId ? { primaryChatId: effectiveChatId } : {}),
      adminEmails: parseChatIds(config.ADMIN_AGENT_EMAILS),
    });
  await refreshRegistry();
  let registryTimer: NodeJS.Timeout | undefined;
  let registryRefreshing = false;
  if (config.AGENT_SYNC_INTERVAL_MS > 0) {
    registryTimer = setInterval(() => {
      if (registryRefreshing) return; // never overlap a slow refresh
      registryRefreshing = true;
      void refreshRegistry().finally(() => { registryRefreshing = false; });
    }, config.AGENT_SYNC_INTERVAL_MS);
    registryTimer.unref();
  }
  // Declared before the app so readiness and /admin/outbox can report on them once started.
  let workers: OutboxWorker[] = [];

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
    // Who may reply is decided by the agent registry (sign-up / GB roster); the environment only vouches
    // for the primary admin chat (agentChatId above). TELEGRAM_REPLY_CHAT_IDS no longer authorizes anyone.
    replyChatIds: dedupeChatIds([effectiveChatId ?? '', ...parseChatIds(config.TELEGRAM_REPLY_CHAT_IDS)]),
    // Ready = DB reachable AND every outbox lane is making progress. A stuck worker (which `select 1`
    // alone can't see) fails readiness instead of silently halting delivery.
    checkReady: async () => {
      await handle.db.execute(sql`select 1`);
      return workers.length > 0 && workers.every((w) => w.health().healthy);
    },
    workerHealth: () => workers.map((w) => w.health()),
  });
  if (!config.META_APP_SECRET) {
    app.log.warn('META_APP_SECRET not set: /webhooks/whatsapp is NOT registered');
  }
  if (parseChatIds(config.TELEGRAM_REPLY_CHAT_IDS).length > 0) {
    app.log.warn(
      'TELEGRAM_REPLY_CHAT_IDS is set but no longer authorizes replies: those chats must link via Telegram sign-up (share contact)',
    );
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
  // chats from TELEGRAM_AGENT_CHAT_IDS. Who may REPLY is decided separately (agent registry + primary
  // admin chat) — receiving a card does not by itself authorize replying.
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
    identifyWaitMs: config.RELAY_IDENTIFY_WAIT_MS,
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
    claimMaxAgeMs: config.CLAIM_MAX_AGE_MS,
  });
  // Two lanes over one outbox: guest/agent delivery never waits behind Guided Boost calls. Each lane
  // claims only as many jobs as it can start (batch = concurrency), so no claimed job sits waiting
  // while its visibility timeout runs out. One alert throttle across lanes: one alert per incident.
  const alertThrottle = new AlertThrottle(10 * 60_000);
  // Alerts reach the admin chat directly; each delivered alert is also recorded in GB's relay log.
  const alerter = new TelegramAlerter(telegram, effectiveChatId, logger, (chatId, messageId, text) =>
    enqueueRelayLog(outboxRepo, { chatId, direction: 'to_agent', messageId, kind: 'alert', text }));
  const makeWorker = (lane: typeof DELIVERY_LANE | typeof GB_LANE, concurrency: number) =>
    new OutboxWorker({
      repo: outboxRepo,
      registry,
      alerter,
      alertThrottle,
      logger,
      lane,
      concurrency,
      batchSize: concurrency,
      jobTimeoutMs: config.OUTBOX_JOB_TIMEOUT_MS,
      incidentRetryMs: config.OUTBOX_INCIDENT_RETRY_MS,
      stopTimeoutMs: config.SHUTDOWN_GRACE_MS,
      maxAttempts: config.OUTBOX_MAX_ATTEMPTS,
      backoffBaseMs: config.OUTBOX_BACKOFF_BASE_MS,
      pollIntervalMs: config.OUTBOX_POLL_INTERVAL_MS,
    });
  workers = [
    makeWorker(DELIVERY_LANE, config.OUTBOX_DELIVERY_CONCURRENCY),
    makeWorker(GB_LANE, config.OUTBOX_GB_CONCURRENCY),
  ];
  for (const w of workers) w.start();

  // Single deterministic sequence: stop HTTP, drain every lane (in parallel, within the grace period),
  // then close the DB — but only if nothing is still running against it.
  const shutdown = createShutdown({
    app,
    worker: {
      stop: async () => {
        if (registryTimer) clearInterval(registryTimer);
        const drained = await Promise.all(workers.map((w) => w.stop()));
        return drained.every(Boolean);
      },
    },
    db: handle,
    logger,
  });
  for (const sig of ['SIGTERM', 'SIGINT'] as const) {
    process.once(sig, () => {
      void shutdown().then(() => process.exit(0));
    });
  }
  // A fatal error leaves the process in an unknown state: stop taking work, drain what we can within
  // the grace period, and exit non-zero so the platform restarts a clean instance. Never resume.
  let fatal = false;
  const onFatal = (origin: string) => (err: unknown) => {
    if (fatal) return;
    fatal = true;
    logger.fatal(
      { event: 'process_fatal', origin, err: err instanceof Error ? { name: err.name, message: err.message, stack: err.stack } : String(err) },
      'fatal process error; shutting down',
    );
    const hardStop = setTimeout(() => process.exit(1), config.SHUTDOWN_GRACE_MS + 5_000);
    hardStop.unref();
    void shutdown().finally(() => process.exit(1));
  };
  process.on('unhandledRejection', onFatal('unhandledRejection'));
  process.on('uncaughtException', onFatal('uncaughtException'));
  await app.listen({ port: config.PORT, host: '0.0.0.0' });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
