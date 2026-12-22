import { describe, it, expect, vi } from 'vitest';
import { makeRelayToTelegram, IDENTIFY_WAIT_HARD_CAP_FACTOR } from '../../../src/outbox/handlers/relay-to-telegram.js';
import { DeferJobError } from '../../../src/outbox/errors.js';
import { classifyTelegramFailure } from '../../../src/providers/telegram/errors.js';
import type { OutboxJob } from '../../../src/outbox/repo.js';

const WINDOW = 30_000;
const T0 = new Date('2026-12-23T10:00:00Z').getTime();

/**
 * Relay handler over in-memory state. `convo` is mutable so a test can let identify "land" between
 * reads; `clock.t` drives the wait window; relay rows are real enough to prove per-chat dedupe.
 */
function harness(opts: { startedAt?: number; identifyPending?: boolean; sendFails?: Record<string, Error[]> } = {}) {
  const clock = { t: T0 };
  const convo: Record<string, unknown> = { waPhone: '+15550001', gbConversationId: null, routingRecipients: null, ownerEmail: null };
  const reads = { n: 0, landAfterRead: -1 }; // identify lands right after read number N (race simulation)
  const delivered: string[] = [];
  const rows = new Set<string>();
  const handler = makeRelayToTelegram({
    conversations: {
      getById: async () => {
        reads.n += 1;
        const snapshot = { ...convo };
        if (reads.n === reads.landAfterRead) Object.assign(convo, { gbConversationId: 'gbc', routingRecipients: [{ agentEmail: 'owner@hw.test', name: 'O' }] });
        return snapshot;
      },
    } as any,
    messages: { getById: async () => ({ text: 'hello' }) } as any,
    relays: {
      findBySourceAndChat: async (m: string, c: string) => (rows.has(m + c) ? {} : undefined),
      insert: async (r: any) => { rows.add(r.sourceMessageId + r.telegramChatId); },
    } as any,
    agents: { findActiveChatIdsByEmails: async (e: string[]) => e.map((x) => (x === 'owner@hw.test' ? 'OWNER' : x)) } as any,
    telegram: {
      send: vi.fn(async (chat: number | string) => {
        const q = opts.sendFails?.[String(chat)];
        if (q && q.length) throw q.shift()!;
        delivered.push(String(chat));
        return { messageId: delivered.length };
      }),
      editMessage: vi.fn(),
    },
    adminFallbackChatIds: ['ADMIN'],
    identifyWaitMs: WINDOW,
    identifyPending: async () => opts.identifyPending ?? true,
    now: () => new Date(clock.t),
    startedAt: new Date(opts.startedAt ?? T0),
  });
  const job = (createdAt = T0, attempts = 0) =>
    ({ payload: { conversationId: 'c', messageId: 'm' }, createdAt: new Date(createdAt), attempts } as unknown as OutboxJob);
  const identify = () => Object.assign(convo, { gbConversationId: 'gbc', routingRecipients: [{ agentEmail: 'owner@hw.test', name: 'O' }] });
  return { handler, clock, delivered, job, identify, reads };
}

describe('R1 unit: wait window semantics', () => {
  it('defers (no attempt consumed — a DeferJobError) while inside the window', async () => {
    const h = harness();
    h.clock.t = T0 + 29_000;
    await expect(h.handler(h.job())).rejects.toBeInstanceOf(DeferJobError);
    expect(h.delivered).toEqual([]);
  });

  it('identify after ~10s routes to the owner', async () => {
    const h = harness();
    h.clock.t = T0 + 10_000;
    await expect(h.handler(h.job())).rejects.toBeInstanceOf(DeferJobError);
    h.identify();
    await h.handler(h.job());
    expect(h.delivered).toEqual(['OWNER']);
  });

  it('falls back to the admins once the window has elapsed with identify still pending', async () => {
    const h = harness();
    h.clock.t = T0 + WINDOW;
    await h.handler(h.job());
    expect(h.delivered).toEqual(['ADMIN']);
  });

  it('restart: time the service was DOWN does not count — no premature fallback after a restart', async () => {
    // Job created at T0; the service was down and restarted at T0+120s (window already "past" by wall clock).
    const h = harness({ startedAt: T0 + 120_000 });
    h.clock.t = T0 + 125_000; // 5s after restart
    await expect(h.handler(h.job(T0))).rejects.toBeInstanceOf(DeferJobError); // still waiting
    h.clock.t = T0 + 150_000; // a full window after restart
    await h.handler(h.job(T0));
    expect(h.delivered).toEqual(['ADMIN']);
  });

  it('restart loop cannot postpone the fallback forever: the absolute cap from creation wins', async () => {
    const cap = WINDOW * IDENTIFY_WAIT_HARD_CAP_FACTOR;
    const h = harness({ startedAt: T0 + cap }); // the process (re)started just now, at the cap
    h.clock.t = T0 + cap; // 0s since restart, but cap reached since creation
    await h.handler(h.job(T0));
    expect(h.delivered).toEqual(['ADMIN']);
  });

  it('reclaim does not reset or bypass the window: attempts are irrelevant, only time counts', async () => {
    const h = harness();
    h.clock.t = T0 + 5_000;
    // A reclaimed job (attempts bumped by a crash reclaim) is still inside the window -> waits.
    await expect(h.handler(h.job(T0, 3))).rejects.toBeInstanceOf(DeferJobError);
    // And a fresh-looking attempt count past the window still falls back (no reset).
    h.clock.t = T0 + WINDOW + 1;
    await h.handler(h.job(T0, 0));
    expect(h.delivered).toEqual(['ADMIN']);
  });

  it('identify already dead-lettered: immediate fallback, no pointless wait', async () => {
    const h = harness({ identifyPending: false });
    await h.handler(h.job()); // t = T0, zero wait
    expect(h.delivered).toEqual(['ADMIN']);
  });

  it('boundary race: identify lands between the first read and the fallback -> re-run to the owner, admins never get it', async () => {
    const h = harness();
    h.clock.t = T0 + WINDOW; // decision point: window just elapsed
    h.reads.landAfterRead = 1; // identify commits right after the handler's first read
    const err = await h.handler(h.job()).catch((e) => e);
    expect(err).toBeInstanceOf(DeferJobError); // re-route instead of falling back
    expect(h.delivered).toEqual([]);
    await h.handler(h.job()); // the immediate re-run sees the owner
    expect(h.delivered).toEqual(['OWNER']);
  });

  it('per-recipient isolation and dedupe still hold after a wait (transient failure retries only that chat)', async () => {
    const h = harness({ sendFails: { OWNER: [classifyTelegramFailure('sendMessage', 502, 'Bad Gateway')] } });
    h.identify();
    await expect(h.handler(h.job())).rejects.toMatchObject({ retryable: true });
    await h.handler(h.job());
    await h.handler(h.job()); // a further replay
    expect(h.delivered).toEqual(['OWNER']); // exactly once
  });
});
