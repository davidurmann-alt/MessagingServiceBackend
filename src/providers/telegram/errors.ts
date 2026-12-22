/**
 * Telegram Bot API failure, classified so callers (and the outbox worker) can react correctly.
 *
 * The worker already understands `retryable === false` (dead-letter, no retry). This adds:
 *  - `recipientPermanent`: the failure is about THIS chat (blocked the bot, chat gone, invalid id). A
 *    fan-out should skip that recipient and keep delivering to the others.
 *  - `retryAfterMs`: Telegram's own 429 `parameters.retry_after`, which the worker honours.
 *  - `incident`: the bot itself is unusable (bad/revoked token). Every send will fail the same way, so
 *    jobs are paused rather than dead-lettered (see outbox/errors.ts).
 */
export class TelegramApiError extends Error {
  readonly name = 'TelegramApiError';
  constructor(
    message: string,
    readonly status: number | undefined,
    readonly description: string,
    readonly retryable: boolean,
    readonly recipientPermanent: boolean,
    readonly retryAfterMs?: number,
    readonly incident?: 'telegram_auth',
  ) {
    super(message);
  }
}

/** 400 descriptions that mean "this chat can never receive" rather than "this request was malformed". */
const DEAD_CHAT_400 = /chat not found|user not found|peer_id_invalid|chat_id is empty|have no rights to send|group chat was (upgraded|deactivated)|bot is not a member/i;

export function classifyTelegramFailure(
  method: string,
  status: number | undefined,
  description: string,
  retryAfterSec?: number,
): TelegramApiError {
  const msg = `Telegram ${method} failed: ${status ?? 'network'} ${description}`.trim();
  // Network error / timeout: transient.
  if (status === undefined) return new TelegramApiError(msg, undefined, description, true, false);
  // Rate limited: retry, after Telegram's own delay when given.
  if (status === 429) {
    const ms = typeof retryAfterSec === 'number' && retryAfterSec > 0 ? retryAfterSec * 1000 : undefined;
    return new TelegramApiError(msg, status, description, true, false, ms);
  }
  // Server side: transient.
  if (status >= 500) return new TelegramApiError(msg, status, description, true, false);
  // Bad or revoked bot token: nothing will work until an operator fixes it. Pause, don't dead-letter.
  if (status === 401 || status === 404) {
    return new TelegramApiError(msg, status, description, true, false, undefined, 'telegram_auth');
  }
  // Blocked by the user, kicked, user deactivated: permanent for this recipient.
  if (status === 403) return new TelegramApiError(msg, status, description, false, true);
  // 400: either the chat is unusable (permanent for this recipient) or the request itself is
  // invalid (e.g. "message is too long", "message is not modified") — permanent either way.
  return new TelegramApiError(msg, status, description, false, DEAD_CHAT_400.test(description));
}

export function isTelegramApiError(err: unknown): err is TelegramApiError {
  return err instanceof TelegramApiError;
}

/**
 * Telegram rejects text over 4096 characters (UTF-16 code units, which is JS `string.length`). Fit
 * `text` under a safe limit, ending with an explicit marker so a cut is never silent. Prefers to cut
 * at a line break or space near the limit so words are not split.
 */
export const TELEGRAM_TEXT_LIMIT = 4096;
export const TELEGRAM_SAFE_LIMIT = 4000;

export function fitTelegramText(text: string, limit = TELEGRAM_SAFE_LIMIT): string {
  if (text.length <= limit) return text;
  const omitted = (n: number) => `\n… [truncated: ${n} more characters]`;
  // Reserve room for the marker (worst case: the full omitted count).
  const room = limit - omitted(text.length).length;
  let cut = Math.max(0, room);
  const soft = Math.max(text.lastIndexOf('\n', cut), text.lastIndexOf(' ', cut));
  if (soft > cut * 0.8) cut = soft;
  // Never split a UTF-16 surrogate pair (would leave a lone surrogate Telegram rejects).
  const code = text.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  return text.slice(0, cut).trimEnd() + omitted(text.length - cut);
}
