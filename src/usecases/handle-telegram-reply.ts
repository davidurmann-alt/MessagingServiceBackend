import type { ConversationsRepo } from '../db/conversations.repo.js';
import type { TelegramRelaysRepo } from '../db/telegram-relays.repo.js';
import type { OutboxRepo } from '../outbox/repo.js';
import type { TelegramProvider } from '../providers/telegram/provider.js';
import type { TelegramInbound } from '../providers/telegram/types.js';

export interface TelegramReplyDeps {
  provider: Pick<TelegramProvider, 'send'>;
  conversationsRepo: ConversationsRepo;
  relaysRepo: TelegramRelaysRepo;
  outboxRepo: OutboxRepo;
}

export async function handleTelegramReply(deps: TelegramReplyDeps, msg: TelegramInbound): Promise<void> {
  const text = msg.text?.trim();
  if (!text) return;
  const chat = String(msg.chatId);

  const enqueue = (conversationId: string, outText: string) =>
    deps.outboxRepo.enqueue({
      type: 'wa_send_outbound',
      // replyChatId records WHICH authorized chat sent this, so GB attributes the sender correctly.
      payload: { conversationId, text: outText, replyChatId: chat },
      idempotencyKey: `wasend:tg:${chat}:${msg.messageId}`,
    });

  if (msg.replyToMessageId !== undefined) {
    const row = await deps.relaysRepo.findByTelegramMessage(chat, String(msg.replyToMessageId));
    if (!row || !row.conversationId) {
      await deps.provider.send(msg.chatId, "⚠️ Couldn't match that reply to a conversation.");
      return;
    }
    if (row.kind === 'pending_confirm') {
      if (!row.draftText) {
        await deps.provider.send(msg.chatId, "⚠️ Couldn't match that reply to a conversation.");
        return;
      }
      await enqueue(row.conversationId, row.draftText);
      return;
    }
    await enqueue(row.conversationId, text);
    return;
  }

  // Ambiguous: never auto-send. Propose the most recent guest and ask for confirmation.
  const proposed = await deps.conversationsRepo.mostRecentByLastInbound();
  if (!proposed) {
    await deps.provider.send(msg.chatId, 'No conversations yet — nothing to reply to.');
    return;
  }
  const prompt =
    `❓ No reply target. Send "${text}" to guest ${proposed.waPhone} (${proposed.brand})? ` +
    `Reply to THIS message to confirm, or reply to a specific message.`;
  const { messageId } = await deps.provider.send(msg.chatId, prompt);
  await deps.relaysRepo.insertPendingConfirm({
    telegramChatId: chat,
    telegramMessageId: String(messageId),
    conversationId: proposed.id,
    draftText: text,
  });
}
