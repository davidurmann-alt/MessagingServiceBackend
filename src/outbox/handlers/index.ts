import type { Logger } from 'pino';
import type { Db } from '../../db/client.js';
import { ConversationsRepo } from '../../db/conversations.repo.js';
import { MessagesRepo } from '../../db/messages.repo.js';
import { TelegramRelaysRepo } from '../../db/telegram-relays.repo.js';
import { AgentsRepo } from '../../db/agents.repo.js';
import type { GuidedBoostClient } from '../../guidedboost/client.js';
import { makeProcessInboundWhatsapp } from '../../usecases/process-inbound-whatsapp.js';
import type { HandlerRegistry } from '../registry.js';
import type { OutboxRepo } from '../repo.js';
import { makeGbIdentify } from './gb-identify.js';
import { makeGbRecordOutbound } from './gb-record-outbound.js';
import { makeGbClaim } from './gb-claim.js';
import { makeGbRelease } from './gb-release.js';
import { makeWaSendOutbound, type WaSender } from './wa-send-outbound.js';
import { makeGbRecordInbound } from './gb-record-inbound.js';
import { makeRelayToTelegram, type TelegramSender } from './relay-to-telegram.js';
import { makeHandleWhatsappStatus } from '../../usecases/handle-whatsapp-status.js';
import { makeGbUpdateStatus } from './gb-update-status.js';
import { makeGbRelayLog } from './gb-relay-log.js';
import { makeGbLinkEmail } from './gb-link-email.js';
import { makeTelegramEnrich } from './telegram-enrich.js';

export function registerInboundPipeline(
  registry: HandlerRegistry,
  d: {
    db: Db;
    outbox: OutboxRepo;
    gb: GuidedBoostClient;
    telegram: TelegramSender;
    /** Single authorized agent chat (back-compat). The admin fallback when relayChatIds is unset. */
    agentChatId: string;
    /** Admin fallback chats (the configured agent + extras). Used only when routing can't resolve. */
    relayChatIds?: string[];
    /** Registry: resolves routing.recipients (agent emails) to their private Telegram chats. */
    agents?: AgentsRepo;
    /** Relay attempts to wait for identify before using the admin fallback. */
    fallbackAfterAttempts?: number;
    logger?: Logger;
  },
): void {
  const conversations = new ConversationsRepo(d.db);
  const messages = new MessagesRepo(d.db);
  const relays = new TelegramRelaysRepo(d.db);
  const agents = d.agents ?? new AgentsRepo(d.db);
  // Admin fallback: the explicit recipient set, else the single authorized agent chat. NOT a broadcast.
  const adminFallbackChatIds = d.relayChatIds ?? (d.agentChatId ? [d.agentChatId] : []);
  registry.register('process_inbound_whatsapp', makeProcessInboundWhatsapp({ conversations, messages, outbox: d.outbox }));
  registry.register(
    'relay_to_telegram',
    makeRelayToTelegram({
      conversations,
      messages,
      relays,
      telegram: d.telegram,
      agents,
      adminFallbackChatIds,
      outbox: d.outbox,
      ...(d.fallbackAfterAttempts !== undefined ? { fallbackAfterAttempts: d.fallbackAfterAttempts } : {}),
    }),
  );
  registry.register('gb_identify', makeGbIdentify({ conversations, gb: d.gb, outbox: d.outbox }));
  registry.register('gb_record_inbound', makeGbRecordInbound({ conversations, messages, gb: d.gb }));
  registry.register('telegram_enrich', makeTelegramEnrich({ conversations, messages, relays, telegram: d.telegram }));
  // Non-blocking relay transcript logger (records bot↔agent lines in GB; idempotent on Telegram message id).
  registry.register('gb_relay_log', makeGbRelayLog({ gb: d.gb }));
  // Link an unrecognised guest to their agent by an address they gave (guest-supplied email).
  registry.register('gb_link_email', makeGbLinkEmail({ conversations, agents, gb: d.gb, telegram: d.telegram }));
}

export function registerOutboundPipeline(
  registry: HandlerRegistry,
  d: {
    db: Db;
    outbox: OutboxRepo;
    gb: GuidedBoostClient;
    telegram: TelegramSender;
    agentChatId: string;
    whatsapp: WaSender;
    logger?: Logger;
    agentEmail?: string;
    resolveAgentEmail?: () => Promise<string | undefined>;
    /** Agent registry for multi-agent outbound attribution (M1). */
    agents?: AgentsRepo;
  },
): void {
  const conversations = new ConversationsRepo(d.db);
  const messages = new MessagesRepo(d.db);
  const relays = new TelegramRelaysRepo(d.db);
  const agents = d.agents ?? new AgentsRepo(d.db);
  const resolver = {
    ...(d.agents ? { agents: d.agents } : {}),
    ...(d.agentEmail ? { agentEmail: d.agentEmail } : {}),
    ...(d.resolveAgentEmail ? { resolveAgentEmail: d.resolveAgentEmail } : {}),
    ...(d.agentChatId ? { agentChatId: d.agentChatId } : {}),
  };
  // Claim gate: an agent's reply must claim the guest before it is forwarded (owner-based ownership).
  registry.register(
    'gb_claim',
    makeGbClaim({ conversations, gb: d.gb, outbox: d.outbox, telegram: d.telegram, ...resolver }),
  );
  // Release: an agent gives back a guest who turned out not to be theirs (multi-step ask/answer).
  registry.register(
    'gb_release',
    makeGbRelease({ conversations, relays, agents, gb: d.gb, telegram: d.telegram, ...resolver }),
  );
  registry.register(
    'wa_send_outbound',
    makeWaSendOutbound({
      db: d.db,
      conversations,
      messages,
      outbox: d.outbox,
      whatsapp: d.whatsapp,
      telegram: d.telegram,
      agentChatId: d.agentChatId,
      logger: d.logger,
    }),
  );
  registry.register('gb_record_outbound', makeGbRecordOutbound({ conversations, messages, gb: d.gb, agents: d.agents, agentEmail: d.agentEmail, resolveAgentEmail: d.resolveAgentEmail, agentChatId: d.agentChatId }));
  registry.register('handle_whatsapp_status', makeHandleWhatsappStatus({ messages, outbox: d.outbox, logger: d.logger }));
  registry.register('gb_update_status', makeGbUpdateStatus({ gb: d.gb }));
}
