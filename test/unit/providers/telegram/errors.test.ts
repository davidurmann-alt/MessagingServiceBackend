import nock from 'nock';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { TelegramProvider } from '../../../../src/providers/telegram/provider.js';
import {
  classifyTelegramFailure, fitTelegramText, isTelegramApiError, TELEGRAM_SAFE_LIMIT, TELEGRAM_TEXT_LIMIT,
} from '../../../../src/providers/telegram/errors.js';
import { formatRelayCard } from '../../../../src/usecases/relay-card.js';

const p = new TelegramProvider({ botToken: 'TOK', webhookSecret: 's' });
beforeAll(() => nock.disableNetConnect());
afterEach(() => nock.cleanAll());

describe('M9: Telegram failure classification', () => {
  it('403 (bot blocked) is permanent FOR THE RECIPIENT — never retried', () => {
    const e = classifyTelegramFailure('sendMessage', 403, 'Forbidden: bot was blocked by the user');
    expect(e.retryable).toBe(false);
    expect(e.recipientPermanent).toBe(true);
  });
  it('400 "chat not found" is permanent for the recipient; other 400s are permanent for the request', () => {
    expect(classifyTelegramFailure('sendMessage', 400, 'Bad Request: chat not found').recipientPermanent).toBe(true);
    const tooLong = classifyTelegramFailure('sendMessage', 400, 'Bad Request: message is too long');
    expect(tooLong.retryable).toBe(false);
    expect(tooLong.recipientPermanent).toBe(false);
  });
  it('429 is retryable and carries Telegram\'s retry_after (seconds -> ms)', () => {
    const e = classifyTelegramFailure('sendMessage', 429, 'Too Many Requests: retry after 7', 7);
    expect(e.retryable).toBe(true);
    expect(e.retryAfterMs).toBe(7000);
  });
  it('5xx and network failures are transient', () => {
    expect(classifyTelegramFailure('sendMessage', 502, 'Bad Gateway').retryable).toBe(true);
    expect(classifyTelegramFailure('sendMessage', undefined, 'TimeoutError').retryable).toBe(true);
  });
  it('401/404 (bad or revoked bot token) is an incident: paused, not dead-lettered', () => {
    expect(classifyTelegramFailure('sendMessage', 401, 'Unauthorized').incident).toBe('telegram_auth');
    expect(classifyTelegramFailure('sendMessage', 404, 'Not Found').incident).toBe('telegram_auth');
  });
});

describe('M9: provider throws classified errors (and never leaks the token)', () => {
  it('403 from the API -> TelegramApiError, recipientPermanent', async () => {
    nock('https://api.telegram.org').post('/botTOK/sendMessage')
      .reply(403, { ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' });
    const e = await p.send(1, 'x').catch((x) => x);
    expect(isTelegramApiError(e)).toBe(true);
    expect(e.recipientPermanent).toBe(true);
    expect(String(e.message)).not.toContain('TOK');
  });
  it('429 -> retryAfterMs from parameters.retry_after', async () => {
    nock('https://api.telegram.org').post('/botTOK/sendMessage')
      .reply(429, { ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 3 } });
    const e = await p.send(1, 'x').catch((x) => x);
    expect(e.retryAfterMs).toBe(3000);
    expect(e.retryable).toBe(true);
  });
  it('network failure -> transient TelegramApiError; message never contains the bot token', async () => {
    nock('https://api.telegram.org').post('/botTOK/sendMessage').replyWithError('ECONNRESET');
    const e = await p.send(1, 'x').catch((x) => x);
    expect(isTelegramApiError(e)).toBe(true);
    expect(e.retryable).toBe(true);
    expect(String(e.message)).not.toContain('TOK');
  });
});

describe('M4: Telegram 4096-character limit', () => {
  it('leaves short text unchanged', () => {
    expect(fitTelegramText('hello')).toBe('hello');
  });
  it('cuts long text under the limit with an explicit marker (never silently)', () => {
    const out = fitTelegramText('word '.repeat(2000)); // 10,000 chars
    expect(out.length).toBeLessThanOrEqual(TELEGRAM_SAFE_LIMIT);
    expect(out).toMatch(/… \[truncated: \d+ more characters\]$/);
  });
  it('never splits a surrogate pair (a lone surrogate would make Telegram reject the message)', () => {
    const out = fitTelegramText('😀'.repeat(3000)); // 6000 UTF-16 units
    const body = out.replace(/\n… \[truncated.*$/s, '');
    expect(body.length % 2).toBe(0);
    expect(() => encodeURIComponent(body)).not.toThrow(); // throws URIError on a lone surrogate
  });
  it('the provider sends a fitted text, so an over-long message is delivered instead of rejected', async () => {
    let sentText = '';
    nock('https://api.telegram.org').post('/botTOK/sendMessage', (b: { text: string }) => { sentText = b.text; return true; })
      .reply(200, { ok: true, result: { message_id: 1 } });
    await p.send(1, 'x'.repeat(9000));
    expect(sentText.length).toBeLessThanOrEqual(TELEGRAM_TEXT_LIMIT);
    expect(sentText).toContain('[truncated:');
  });
  it('a relay card keeps who/phone/owner and the #conv tag, trimming only the guest text', () => {
    const card = formatRelayCard({ conversationId: 'conv-123', phone: '+15550001', text: 'z'.repeat(6000), guestFirstName: 'Maya', leadOwner: 'Sue' });
    expect(card.length).toBeLessThanOrEqual(TELEGRAM_SAFE_LIMIT);
    expect(card).toMatch(/^🆕 Maya/);
    expect(card).toContain('📞 +15550001');
    expect(card).toContain('👤 Sue');
    expect(card).toMatch(/#conv:conv-123$/);
    expect(card).toContain('[truncated:');
  });
});
