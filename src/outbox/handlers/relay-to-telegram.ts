import type { AgentsRepo } from '../../db/agents.repo.js';
import type { ConversationsRepo } from '../../db/conversations.repo.js';
import type { MessagesRepo } from '../../db/messages.repo.js';
import type { TelegramRelaysRepo } from '../../db/telegram-relays.repo.js';
import type { AgentRef } from '../../guidedboost/client.js';
import type { MediaRef } from '../../providers/provider.types.js';
import { formatRelayCard } from '../../usecases/relay-card.js';
import type { OutboxRepo } from '../repo.js';
import type { OutboxHandler } from '../registry.js';

export interface TelegramSender {
  send(chatId: number | string, text: string): Promise<{ messageId: number }>;
  editMessage(chatId: number | string, messageId: number, text: string): Promise<void>;
}

export interface RelayDeps {
  conversations: ConversationsRepo;
  messages: MessagesRepo;
  relays: TelegramRelaysRepo;
  telegram: TelegramSender;
  /** Registry used to resolve routing.recipients (agent emails) to their private Telegram chats. */
  agents: AgentsRepo;
  /**
   * Admin fallback chats. The card goes here ONLY when routing cannot be resolved to any registered
   * recipient chat AND we have either already identified (so routing is genuinely empty) or waited out
   * the retry window. This is the safe fallback that keeps a guest from ever becoming invisible — it is
   * NOT a broadcast to every agent.
   */
  adminFallbackChatIds: string[];
  /** How many relay attempts to WAIT for identify to resolve routing before using the admin fallback. */
  fallbackAfterAttempts?: number;
  /** When set, each delivered card is logged to GB's relay transcript (non-blocking, idempotent). */
  outbox?: OutboxRepo;
}

/** De-duplicate while preserving order; drop empties. */
function uniqueChatIds(ids: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    const id = String(raw).trim();
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

const DEFAULT_FALLBACK_AFTER = 3;

/**
 * Owner-based routing (identify-first). The card is delivered ONLY to the chats GB routed it to
 * (routing.recipients, resolved via the registry), never broadcast. Until identify has resolved
 * routing for a brand-new guest, the job waits (throws → retries) for a short window; after that it
 * falls back to the admin chats so the guest is never invisible. A known guest (owner/routing already
 * persisted from a prior identify) is routed immediately, even during a GB outage.
 */
export function makeRelayToTelegram(deps: RelayDeps): OutboxHandler {
  const fallbackAfter = deps.fallbackAfterAttempts ?? DEFAULT_FALLBACK_AFTER;
  return async (job) => {
    const { conversationId, messageId } = job.payload as { conversationId: string; messageId: string };
    const convo = await deps.conversations.getById(conversationId);
    const msg = await deps.messages.getById(messageId);
    if (!convo || !msg) throw new Error(`relay: missing conversation or message (${conversationId}/${messageId})`);

    // Resolve routing → chats. recipients take priority; else the sticky owner; else nothing yet.
    const recipients = (convo.routingRecipients as AgentRef[] | null) ?? null;
    let chatIds: string[] = [];
    if (recipients && recipients.length > 0) {
      chatIds = await deps.agents.findActiveChatIdsByEmails(recipients.map((r) => r.agentEmail));
    } else if (convo.ownerEmail) {
      chatIds = await deps.agents.findActiveChatIdsByEmails([convo.ownerEmail]);
    }
    chatIds = uniqueChatIds(chatIds);

    if (chatIds.length === 0) {
      // No resolved recipients. Either identify hasn't run yet (wait) or routing is genuinely empty
      // / no recipient has a registered chat (admin fallback). gb_conversation_id marks identify done.
      const identified = Boolean(convo.gbConversationId);
      if (!identified && job.attempts < fallbackAfter) {
        throw new Error('relay: routing not resolved yet (waiting for identify)');
      }
      chatIds = uniqueChatIds(deps.adminFallbackChatIds);
      if (chatIds.length === 0) return; // nothing configured; nothing to relay
    }

    const card = formatRelayCard({
      conversationId,
      phone: convo.waPhone,
      text: msg.text,
      media: msg.media as MediaRef | null,
      ...(convo.ownerName ? { leadOwner: convo.ownerName } : {}),
    });
    // Fan out: one message + one mapping row per recipient. Per-recipient idempotency means a job
    // retry after a partial fan-out re-sends only to the chats that haven't received it yet.
    for (const chatId of chatIds) {
      if (await deps.relays.findBySourceAndChat(messageId, chatId, 'relay')) continue; // already relayed to this chat
      const { messageId: tgId } = await deps.telegram.send(chatId, card);
      await deps.relays.insert({
        telegramChatId: chatId,
        telegramMessageId: String(tgId),
        conversationId,
        sourceMessageId: messageId,
        kind: 'relay',
      });
      // Non-blocking: record the delivered card in GB's relay transcript on its own outbox track.
      if (deps.outbox) {
        await deps.outbox.enqueue({
          type: 'gb_relay_log',
          idempotencyKey: `relaylog:to:${chatId}:${tgId}`,
          payload: {
            chatId,
            direction: 'to_agent',
            kind: 'card',
            providerMessageId: String(tgId),
            conversationId,
            ...(convo.latestGbLeadId ? { leadId: convo.latestGbLeadId } : {}),
          },
        });
      }
    }
  };
}
