import type { Logger } from 'pino';
import { isTelegramApiError } from '../../providers/telegram/errors.js';
import type { OutboxHandler } from '../registry.js';
import type { OutboxRepo } from '../repo.js';
import type { TelegramSender } from './relay-to-telegram.js';
import type { Db } from '../../db/client.js';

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
}

/**
 * Notices that HAND SOMEONE A GUEST. If the recipient can never receive it (blocked the bot, chat
 * gone), that guest is effectively unseen, so an operator must know: the job is dead-lettered (one
 * attempt, visible in /admin/outbox, alerted through the per-type throttle — no spam). Other notices
 * (the acting agent's own confirmations / "not sent" notices) are dropped with a log line.
 */
export const GUEST_HANDOFF_PURPOSES: ReadonlySet<string> = new Set(['release_handover', 'link_email']);

export function makeTelegramNotify(deps: { telegram: TelegramSender; logger?: Logger }): OutboxHandler {
  return async (job) => {
    const p = job.payload as TelegramNotifyPayload;
    try {
      await deps.telegram.send(p.chatId, p.text);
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
  };
}

/** Enqueue one notice per chat (dedupes chats). Pass `exec` to commit with the state change it reports. */
export async function enqueueNotices(
  outbox: OutboxRepo,
  notices: { chatId: string; text: string }[],
  opts: { purpose: string; keyPrefix: string },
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
        payload: { chatId, text: n.text, purpose: opts.purpose } satisfies TelegramNotifyPayload,
        idempotencyKey: `notify:${opts.keyPrefix}:${chatId}`,
      },
      exec,
    );
  }
}
