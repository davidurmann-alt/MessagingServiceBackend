import { describe, it, expect, vi } from 'vitest';
import { makeRelayToTelegram } from '../../../src/outbox/handlers/relay-to-telegram.js';
import { makeTelegramNotify } from '../../../src/outbox/handlers/telegram-notify.js';
import { classifyTelegramFailure } from '../../../src/providers/telegram/errors.js';
import type { OutboxJob } from '../../../src/outbox/repo.js';

const job = { payload: { conversationId: 'conv-1', messageId: 'm1' }, attempts: 0 } as unknown as OutboxJob;
const blocked = () => classifyTelegramFailure('sendMessage', 403, 'Forbidden: bot was blocked by the user');
const flaky = () => classifyTelegramFailure('sendMessage', 502, 'Bad Gateway');

/**
 * A relay handler wired to in-memory fakes. `failures[chat]` is a queue of errors that chat's next
 * sends throw (then it succeeds). The relay-row store is real enough to prove per-chat idempotency.
 */
function relayWith(opts: { recipients: string[]; fallback?: string[]; failures?: Record<string, Error[]> }) {
  const delivered: string[] = [];
  const rows = new Set<string>();
  const failures = opts.failures ?? {};
  const send = vi.fn(async (chatId: number | string, _text: string) => {
    const q = failures[String(chatId)];
    if (q && q.length) throw q.shift()!;
    delivered.push(String(chatId));
    return { messageId: delivered.length };
  });
  const handler = makeRelayToTelegram({
    conversations: { getById: async () => ({ waPhone: '+15550001', routingRecipients: opts.recipients.map((c) => ({ agentEmail: `${c}@hw.test`, name: c })), gbConversationId: 'gbc-1' }) } as any,
    messages: { getById: async () => ({ text: 'hello' }) } as any,
    relays: {
      findBySourceAndChat: async (m: string, c: string) => (rows.has(`${m}:${c}`) ? { id: 'x' } : undefined),
      insert: async (r: { sourceMessageId: string; telegramChatId: string }) => { rows.add(`${r.sourceMessageId}:${r.telegramChatId}`); },
    } as any,
    agents: { findActiveChatIdsByEmails: async (emails: string[]) => emails.map((e) => e.split('@')[0]!) } as any,
    telegram: { send, editMessage: vi.fn() },
    adminFallbackChatIds: opts.fallback ?? [],
  });
  return { handler, delivered, send };
}

describe('H2: relay fan-out isolation', () => {
  it('a blocked recipient does not stop the others; the job completes (no retry storm)', async () => {
    const r = relayWith({ recipients: ['a', 'b', 'c'], failures: { b: [blocked()] } });
    await expect(r.handler(job)).resolves.toBeUndefined(); // permanent-only failures: job done
    expect(r.delivered.sort()).toEqual(['a', 'c']); // a AND c got it although b is blocked
  });

  it('a transient failure retries ONLY that recipient; delivered ones are never duplicated', async () => {
    const r = relayWith({ recipients: ['a', 'b', 'c'], failures: { b: [flaky()] } });
    await expect(r.handler(job)).rejects.toMatchObject({ retryable: true }); // retry for b
    expect(r.delivered.sort()).toEqual(['a', 'c']);
    await r.handler(job); // the outbox retry
    expect(r.delivered.sort()).toEqual(['a', 'b', 'c']); // each exactly once
  });

  it('a 429 surfaces Telegram\'s retry_after so the worker waits at least that long', async () => {
    const r = relayWith({ recipients: ['a', 'b'], failures: { a: [classifyTelegramFailure('sendMessage', 429, 'slow down', 9)] } });
    await expect(r.handler(job)).rejects.toMatchObject({ retryAfterMs: 9000 });
  });

  it('when EVERY recipient is permanently unreachable, the card goes to the admin fallback (guest never invisible)', async () => {
    const r = relayWith({ recipients: ['a', 'b'], fallback: ['admin'], failures: { a: [blocked()], b: [blocked()] } });
    await r.handler(job);
    expect(r.delivered).toEqual(['admin']);
  });

  it('if even the fallback cannot receive it, the job is dead-lettered (visible + alerted), never dropped silently', async () => {
    const r = relayWith({ recipients: ['a'], fallback: ['admin'], failures: { a: [blocked()], admin: [blocked()] } });
    await expect(r.handler(job)).rejects.toMatchObject({ retryable: false });
  });
});

describe('telegram_notify (one durable notice per recipient)', () => {
  const nj = (chatId: string) => ({ payload: { chatId, text: 'hi', purpose: 't' }, attempts: 0 } as unknown as OutboxJob);
  it('a permanently undeliverable recipient is dropped (job succeeds) instead of retrying forever', async () => {
    const h = makeTelegramNotify({ telegram: { send: vi.fn(async () => { throw blocked(); }), editMessage: vi.fn() } });
    await expect(h(nj('x'))).resolves.toBeUndefined();
  });
  it('R3: a guest HANDOFF notice that can never be delivered is dead-lettered (visible + throttled alert), not dropped', async () => {
    const h = makeTelegramNotify({ telegram: { send: vi.fn(async () => { throw blocked(); }), editMessage: vi.fn() } });
    for (const purpose of ['release_handover', 'link_email']) {
      const job = { payload: { chatId: '70007', text: '🔄 Guest handed to you — +15550001', purpose }, attempts: 0 } as unknown as OutboxJob;
      const err = await h(job).catch((e) => e);
      expect(err).toMatchObject({ retryable: false }); // one attempt, no retry storm
      expect(String(err.message)).toContain(purpose);
      expect(String(err.message)).not.toContain('15550001'); // the alert carries no guest data
    }
  });
  it('R3: the acting agent\'s own confirmation to a blocked chat is still just dropped (no alert)', async () => {
    const h = makeTelegramNotify({ telegram: { send: vi.fn(async () => { throw blocked(); }), editMessage: vi.fn() } });
    const job = { payload: { chatId: '555', text: '✅ Released.', purpose: 'release_confirm' }, attempts: 0 } as unknown as OutboxJob;
    await expect(h(job)).resolves.toBeUndefined();
  });

  it('a transient failure is thrown so the worker retries that one notice', async () => {
    const h = makeTelegramNotify({ telegram: { send: vi.fn(async () => { throw flaky(); }), editMessage: vi.fn() } });
    await expect(h(nj('x'))).rejects.toMatchObject({ retryable: true });
  });
});
