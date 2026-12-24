import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import { newCorrelationId } from '../logging/request-context.js';
import { healthRoutes } from './health.js';
import { whatsappWebhookRoutes } from './webhooks/whatsapp.js';
import { twilioWhatsappWebhookRoutes } from './webhooks/twilio-whatsapp.js';
import { twilioWhatsappStatusRoutes } from './webhooks/twilio-whatsapp-status.js';
import { telegramWebhookRoutes } from './webhooks/telegram.js';
import { adminRoutes } from './admin/routes.js';
import type { AgentsRepo } from '../db/agents.repo.js';
import type { GuidedBoostClient } from '../guidedboost/client.js';
import type { ConversationsRepo } from '../db/conversations.repo.js';
import type { TelegramRelaysRepo } from '../db/telegram-relays.repo.js';
import type { TelegramProvider } from '../providers/telegram/provider.js';
import type { Db } from '../db/client.js';
import type { InboundEventsRepo } from '../db/inbound-events.repo.js';
import type { OutboxRepo } from '../outbox/repo.js';
import type { WhatsAppCloudProvider } from '../providers/whatsapp/provider.js';
import type { TwilioWhatsAppProvider } from '../providers/whatsapp-twilio/provider.js';
import type { WorkerHealth } from '../outbox/worker.js';

export interface AppDeps {
  logger: FastifyBaseLogger;
  checkReady?: () => Promise<boolean>;
  readyTimeoutMs?: number;
  whatsappProvider?: WhatsAppCloudProvider;
  /** Twilio-hosted WhatsApp inbound transport (separate endpoint; requires publicBaseUrl). */
  twilioWhatsappProvider?: TwilioWhatsAppProvider;
  /**
   * Which provider PROCESSES inbound messages. Both inbound routes still register and validate
   * signatures when their provider is configured; the non-selected one quiet-acks (200) without
   * creating events/messages/outbox jobs. Independent of the Twilio outbound status-callback route.
   * Defaults to 'meta' (unchanged behavior when unset).
   */
  inboundProvider?: 'meta' | 'twilio';
  /** External origin (scheme+host) used to validate Twilio signatures behind the Render proxy. */
  publicBaseUrl?: string;
  db?: Db;
  inboundEventsRepo?: InboundEventsRepo;
  outboxRepo?: OutboxRepo;
  telegramProvider?: TelegramProvider;
  conversationsRepo?: ConversationsRepo;
  telegramRelaysRepo?: TelegramRelaysRepo;
  /** Agent registry (M0). Required together with adminApiKey to mount the read-only admin API. */
  agentsRepo?: AgentsRepo;
  /** When set, mounts the read-only /admin API guarded by a constant-time X-Admin-Key check. */
  adminApiKey?: string;
  agentChatId?: string;
  /** Reply-authorized chats (incl. the agent). When set, supersedes agentChatId for the allowlist. */
  replyChatIds?: string[];
  /** Guided Boost client. Enables Telegram agent sign-up (agent-link) and the `/mine` command. */
  gb?: GuidedBoostClient;
  /** Primary agent email (GUIDED_BOOST_AGENT_EMAIL), for resolving the `/mine` caller. */
  agentEmail?: string;
  /** Outbox worker heartbeats (per lane), shown on GET /admin/outbox. */
  workerHealth?: () => WorkerHealth[];
}

export function buildApp(deps: AppDeps): FastifyInstance {
  const app = Fastify({
    loggerInstance: deps.logger,
    genReqId: (req) => newCorrelationId(req.headers['x-correlation-id']),
  });
  app.addHook('onSend', async (req, reply) => {
    reply.header('x-correlation-id', req.id);
  });
  app.register(healthRoutes({ checkReady: deps.checkReady, readyTimeoutMs: deps.readyTimeoutMs }));
  // Exactly one provider PROCESSES inbound messages (default 'meta'). Both routes still register and
  // still validate signatures when their provider is configured; the non-selected route quiet-acks
  // (HTTP 200) WITHOUT creating inbound events, messages, or outbox jobs. This prevents the same
  // physical WhatsApp message being ingested by both Meta and Twilio (duplicate Telegram relays).
  const inboundProvider = deps.inboundProvider ?? 'meta';
  if (deps.whatsappProvider && deps.db && deps.inboundEventsRepo && deps.outboxRepo) {
    app.register(
      whatsappWebhookRoutes({
        db: deps.db,
        provider: deps.whatsappProvider,
        inboundEventsRepo: deps.inboundEventsRepo,
        outboxRepo: deps.outboxRepo,
        active: inboundProvider === 'meta',
      }),
    );
  }
  if (
    deps.twilioWhatsappProvider &&
    deps.publicBaseUrl &&
    deps.db &&
    deps.inboundEventsRepo &&
    deps.outboxRepo
  ) {
    app.register(
      twilioWhatsappWebhookRoutes({
        db: deps.db,
        provider: deps.twilioWhatsappProvider,
        inboundEventsRepo: deps.inboundEventsRepo,
        outboxRepo: deps.outboxRepo,
        publicBaseUrl: deps.publicBaseUrl,
        active: inboundProvider === 'twilio',
      }),
    );
  }
  // Twilio outbound delivery status callbacks: INDEPENDENT of inbound-provider selection — outbound
  // receipts must work whenever Twilio is configured (e.g. Meta inbound + Twilio outbound). Separate
  // endpoint; reuses the same signature auth and the existing status pipeline.
  if (
    deps.twilioWhatsappProvider &&
    deps.publicBaseUrl &&
    deps.db &&
    deps.inboundEventsRepo &&
    deps.outboxRepo
  ) {
    app.register(
      twilioWhatsappStatusRoutes({
        db: deps.db,
        provider: deps.twilioWhatsappProvider,
        inboundEventsRepo: deps.inboundEventsRepo,
        outboxRepo: deps.outboxRepo,
        publicBaseUrl: deps.publicBaseUrl,
      }),
    );
  }
  // Read-only admin API (agents + conversations). Mounts only when both the registry and the key are
  // present — fail-closed: no ADMIN_API_KEY => no admin surface at all.
  if (deps.adminApiKey && deps.agentsRepo && deps.conversationsRepo) {
    app.register(
      adminRoutes({
        agents: deps.agentsRepo,
        conversations: deps.conversationsRepo,
        adminApiKey: deps.adminApiKey,
        ...(deps.outboxRepo ? { outbox: deps.outboxRepo } : {}),
        ...(deps.workerHealth ? { workerHealth: deps.workerHealth } : {}),
      }),
    );
  }
  if (deps.telegramProvider && deps.conversationsRepo && deps.telegramRelaysRepo && deps.outboxRepo) {
    app.register(
      telegramWebhookRoutes({
        provider: deps.telegramProvider,
        conversationsRepo: deps.conversationsRepo,
        relaysRepo: deps.telegramRelaysRepo,
        outboxRepo: deps.outboxRepo,
        agentChatId: deps.agentChatId,
        replyChatIds: deps.replyChatIds,
        // `/mine` command: list the agent's guests. Needs GB + the registry to resolve the caller.
        ...(deps.gb ? { gb: deps.gb } : {}),
        ...(deps.agentsRepo ? { agents: deps.agentsRepo } : {}),
        ...(deps.agentEmail ? { agentEmail: deps.agentEmail } : {}),
        // Agent sign-up over Telegram. Mounts when GB is available; agent-link is the roster authority.
        ...(deps.gb
          ? {
              signup: {
                telegram: deps.telegramProvider,
                gb: deps.gb,
                ...(deps.agentsRepo ? { agents: deps.agentsRepo } : {}),
                outbox: deps.outboxRepo,
                logger: deps.logger,
              },
            }
          : {}),
      }),
    );
  }
  return app;
}
