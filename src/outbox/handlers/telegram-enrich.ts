import type { ConversationsRepo } from '../../db/conversations.repo.js';
import type { MessagesRepo } from '../../db/messages.repo.js';
import type { TelegramRelaysRepo } from '../../db/telegram-relays.repo.js';
import type { MediaRef } from '../../providers/provider.types.js';
import { formatRelayCard } from '../../usecases/relay-card.js';
import type { OutboxHandler } from '../registry.js';
import type { TelegramSender } from './relay-to-telegram.js';

export interface EnrichDeps {
  conversations: ConversationsRepo;
  messages: MessagesRepo;
  relays: TelegramRelaysRepo;
  telegram: TelegramSender;
}

/**
 * Non-blocking enrichment: only ever READS the relay mapping. Failures throw so the worker
 * retries this job on its own track; the mapping is never created, changed or deleted here.
 */
export function makeTelegramEnrich(deps: EnrichDeps): OutboxHandler {
  return async (job) => {
    const p = job.payload as {
      conversationId: string;
      messageId: string;
      leadOwner?: string;
      trip?: string;
      guestFirstName?: string;
    };
    const relays = await deps.relays.findAllBySource(p.messageId, 'relay');
    if (relays.length === 0) throw new Error('telegram_enrich: relay not sent yet'); // retry later
    const convo = await deps.conversations.getById(p.conversationId);
    const msg = await deps.messages.getById(p.messageId);
    if (!convo || !msg) throw new Error('telegram_enrich: missing conversation or message');
    const card = formatRelayCard({
      conversationId: p.conversationId,
      phone: convo.waPhone,
      text: msg.text,
      media: msg.media as MediaRef | null,
      guestFirstName: p.guestFirstName,
      trip: p.trip,
      leadOwner: p.leadOwner,
    });
    // Enrich every recipient's copy. Editing a card that already shows this exact text returns
    // Telegram's "message is not modified" — benign on a retry, so it is tolerated per card.
    for (const relay of relays) {
      try {
        await deps.telegram.editMessage(relay.telegramChatId, Number(relay.telegramMessageId), card);
      } catch (err) {
        if (!/not modified/i.test(err instanceof Error ? err.message : '')) throw err;
      }
    }
  };
}
