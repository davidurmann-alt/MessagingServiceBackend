import type { ConversationsRepo } from '../../db/conversations.repo.js';
import type { MessagesRepo } from '../../db/messages.repo.js';
import type { TelegramRelaysRepo } from '../../db/telegram-relays.repo.js';
import type { MediaRef } from '../../providers/provider.types.js';
import { formatRelayCard } from '../../usecases/relay-card.js';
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
  /** Every recipient chat gets its own copy of the relay card. The first is the authorized agent. */
  agentChatIds: string[];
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

export function makeRelayToTelegram(deps: RelayDeps): OutboxHandler {
  return async (job) => {
    const { conversationId, messageId } = job.payload as { conversationId: string; messageId: string };
    const chatIds = uniqueChatIds(deps.agentChatIds);
    if (chatIds.length === 0) return; // no recipients configured; nothing to relay
    const convo = await deps.conversations.getById(conversationId);
    const msg = await deps.messages.getById(messageId);
    if (!convo || !msg) throw new Error(`relay: missing conversation or message (${conversationId}/${messageId})`);
    const card = formatRelayCard({
      conversationId,
      phone: convo.waPhone,
      text: msg.text,
      media: msg.media as MediaRef | null,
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
    }
  };
}
