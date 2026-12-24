import type { Logger } from 'pino';
import { isTelegramApiError } from '../../providers/telegram/errors.js';
import type { OutboxHandler } from '../registry.js';
import type { OutboxRepo } from '../repo.js';
import type { TelegramSender } from './relay-to-telegram.js';
import type { Db } from '../../db/client.js';
import type { TelegramRelaysRepo } from '../../db/telegram-relays.repo.js';
import type { RelayKind } from '../../guidedboost/client.js';
import { enqueueRelayLog } from './gb-relay-log.js';

/**
 * One Telegram notice to ONE chat, as its own outbox job.
 *
 * Why a job and not an inline send: a notice that follows a state change (a release GB already
 * accepted, an email link, a reply that could not be delivered) must not be lost if Telegram fails,
 * and must not cause the state change to be repeated on retry. The state change and its notices are
 * committed together; each notice then retries on its own, so one failing recipient affects nobody else.
 *
 * Delivery semantics: at-least-once per recipient (a crash between Telegram accepting and the job
 * being marked done re-sends that one notice). A recipient who can never receive (blocked the bot,
 * chat gone) or a request Telegram will never accept is logged and dropped — retrying cannot help.
 */
export interface TelegramNotifyPayload {
  chatId: string;
  text: string;
  /** Short label for logs/ops (e.g. 'release_handover'); never contains guest data. */
  purpose: string;
  /** OUR conversation id when the notice is about a guest (relay log + replyable mapping). */
  conversationId?: string;
  /**
   * The notice hands the recipient a guest they act on by REPLYING to it (release handover, link by
   * email): it is mapped like a card, so their reply goes through the claim gate. messaging.md
   * release: "They claim it by answering, like any unassigned guest."
   */
  replyable?: boolean;
  /** relay-log kind (messaging.md "The relay log"); defaults to 'notice'. */
  logKind?: RelayKind;
}

/**
 * Notices that HAND SOMEONE A GUEST. If the recipient can never receive it (blocked the bot, chat
 * gone), that guest is effectively unseen, so an operator must know: the job is dead-lettered (one
 * attempt, visible in /admin/outbox, alerted through the per-type throttle — no spam). Other notices
 * (the acting agent's own confirmations / "not sent" notices) are dropped with a log line.
 */
export const GUEST_HANDOFF_PURPOSES: ReadonlySet<string> = new Set(['release_handover', 'link_email']);

export function makeTelegramNotify(deps: {
  telegram: TelegramSender;
  /** Maps replyable notices like cards. Without it a replyable notice is sent but not mapped. */
  relays?: Pick<TelegramRelaysRepo, 'insert'>;
  /** Records each delivered notice in GB's relay log. */
  outbox?: OutboxRepo;
  logger?: Logger;
}): OutboxHandler {
  return async (job) => {
    const p = job.payload as TelegramNotifyPayload;
    let sent: { messageId: number };
    try {
      sent = await deps.telegram.send(p.chatId, p.text);
    } catch (err) {
      if (isTelegramApiError(err) && !err.retryable) {
        if (GUEST_HANDOFF_PURPOSES.has(p.purpose)) {
          // Message carries only the purpose, the agent's chat id and Telegram's reason — no guest data.
          throw Object.assign(
            new Error(`guest handoff notice (${p.purpose}) undeliverable to agent chat ${p.chatId}: ${err.description}`),
            { retryable: false },
          );
        }
        deps.logger?.warn(
          { event: 'telegram_notify_undeliverable', purpose: p.purpose, chatId: p.chatId, status: err.status, description: err.description },
          'telegram notice permanently undeliverable; dropped',
        );
        return;
      }
      throw err; // transient / rate limit / incident -> worker retries or pauses
    }
    if (p.replyable && p.conversationId && deps.relays) {
      // Idempotent on (chat, message). A crash before this insert re-sends the notice on retry (at
      // least once) and maps the new copy, so the recipient always has a replyable message.
      await deps.relays.insert({
        telegramChatId: String(p.chatId),
        telegramMessageId: String(sent.messageId),
        conversationId: p.conversationId,
        kind: 'relay',
      });
    }
    await enqueueRelayLog(
      deps.outbox,
      { chatId: p.chatId, direction: 'to_agent', messageId: sent.messageId, kind: p.logKind ?? 'notice', text: p.text, conversationId: p.conversationId ?? null },
      { onError: (err) => deps.logger?.warn({ err, event: 'relay_log_enqueue_failed' }, 'relay log not queued (record only)') },
    );
  };
}

/** Enqueue one notice per chat (dedupes chats). Pass `exec` to commit with the state change it reports. */
export async function enqueueNotices(
  outbox: OutboxRepo,
  notices: { chatId: string; text: string }[],
  opts: { purpose: string; keyPrefix: string; conversationId?: string; replyable?: boolean; logKind?: RelayKind },
  exec?: Db,
): Promise<void> {
  const seen = new Set<string>();
  for (const n of notices) {
    const chatId = String(n.chatId).trim();
    if (!chatId || seen.has(chatId)) continue;
    seen.add(chatId);
    await outbox.enqueue(
      {
        type: 'telegram_notify',
        payload: {
          chatId,
          text: n.text,
          purpose: opts.purpose,
          ...(opts.conversationId ? { conversationId: opts.conversationId } : {}),
          ...(opts.replyable ? { replyable: true } : {}),
          ...(opts.logKind ? { logKind: opts.logKind } : {}),
        } satisfies TelegramNotifyPayload,
        idempotencyKey: `notify:${opts.keyPrefix}:${chatId}`,
      },
      exec,
    );
  }
}
