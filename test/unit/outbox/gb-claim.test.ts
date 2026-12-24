import { describe, it, expect, vi, beforeEach } from 'vitest';
import { makeGbClaim, type GbClaimPayload } from '../../../src/outbox/handlers/gb-claim.js';
import type { OutboxJob } from '../../../src/outbox/repo.js';
import { GuidedBoostHttpError } from '../../../src/guidedboost/http-client.js';
import { DeferJobError } from '../../../src/outbox/errors.js';

const payload: GbClaimPayload = { conversationId: 'conv-1', text: 'hi guest', replyChatId: '555', telegramMessageId: '42' };
const job = (over: Partial<OutboxJob> = {}): OutboxJob => ({ payload, attempts: 0, ...over } as unknown as OutboxJob);
/** Jobs enqueued OTHER than relay-log records (a record never forwards or changes anything). */
const work = (enqueue: { mock: { calls: unknown[][] } }) =>
  enqueue.mock.calls.map((c) => (c[0] as { type: string }).type).filter((t) => t !== 'gb_relay_log');
/** Relay-log lines enqueued, as their payloads. */
const relayLines = (enqueue: { mock: { calls: unknown[][] } }) =>
  enqueue.mock.calls.map((c) => c[0] as { type: string; payload: Record<string, unknown> }).filter((j) => j.type === 'gb_relay_log').map((j) => j.payload);

function deps(over: Record<string, unknown> = {}) {
  const enqueue = vi.fn(async () => ({ id: 'x', inserted: true }));
  const send = vi.fn(async (_chatId: number | string, _text: string) => ({ messageId: 1 }));
  const setRouting = vi.fn(async () => {});
  const getById = vi.fn(async () => ({ gbConversationId: 'gbc-1', latestGbLeadId: 'l1', ownerEmail: null }));
  const claimGuest = vi.fn();
  const findByChatId = vi.fn(async () => ({ active: true, agentEmail: 'sue@hw.test' }));
  return {
    d: {
      conversations: { getById, setRouting },
      gb: { claimGuest },
      outbox: { enqueue },
      telegram: { send },
      agents: { findByChatId },
      agentChatId: '555',
      ...over,
    } as any,
    enqueue, send, setRouting, getById, claimGuest, findByChatId,
  };
}

describe('makeGbClaim', () => {
  let x: ReturnType<typeof deps>;
  beforeEach(() => { x = deps(); });

  it('on a won claim: forwards the reply and records the new owner', async () => {
    x.claimGuest.mockResolvedValue({ claimed: true, owner: { name: 'Sue', email: 'sue@hw.test' } });
    await makeGbClaim(x.d)(job());
    expect(x.claimGuest).toHaveBeenCalledWith({ conversationId: 'gbc-1', agentEmail: 'sue@hw.test', leadId: 'l1' });
    expect(x.enqueue).toHaveBeenCalledWith(expect.objectContaining({
      type: 'wa_send_outbound',
      idempotencyKey: 'wasend:tg:555:42',
      payload: { conversationId: 'conv-1', text: 'hi guest', replyChatId: '555' },
    }));
    expect(x.setRouting).toHaveBeenCalledWith('conv-1', expect.objectContaining({ ownerEmail: 'sue@hw.test', assignmentState: 'assigned' }));
    expect(x.send).not.toHaveBeenCalled();
  });

  it('on a lost claim (409): does NOT forward, tells the agent who owns it', async () => {
    x.claimGuest.mockResolvedValue({ claimed: false, why: 'owned', owner: { name: 'Latisha', email: 'latisha@hw.test' } });
    await makeGbClaim(x.d)(job());
    expect(work(x.enqueue)).toEqual([]);
    expect(x.send).toHaveBeenCalledOnce();
    expect(x.send.mock.calls[0]![1]).toMatch(/Latisha/);
  });

  it('on 403: does NOT forward, tells the agent they are not set up', async () => {
    x.claimGuest.mockRejectedValue(new GuidedBoostHttpError(403, 'forbidden', false));
    await makeGbClaim(x.d)(job());
    expect(work(x.enqueue)).toEqual([]);
    expect(x.send.mock.calls[0]![1]).toMatch(/not set up/i);
  });

  it('on 5xx: rethrows so the outbox retries (reply never dropped)', async () => {
    x.claimGuest.mockRejectedValue(new GuidedBoostHttpError(503, 'boom', true));
    await expect(makeGbClaim(x.d)(job())).rejects.toBeInstanceOf(GuidedBoostHttpError);
    expect(work(x.enqueue)).toEqual([]);
    expect(x.send).not.toHaveBeenCalled();
  });

  // M7: messaging.md §claim — "relay only on 200". Ownership is unknown until identify resolves, so the
  // reply WAITS (a deferral, which uses no retry budget) and is never forwarded unclaimed.
  it('M7: waits while identify is pending and NEVER forwards without a claim; tells the agent after maxAge', async () => {
    const t0 = new Date('2026-12-22T10:00:00Z');
    let now = t0;
    const early = deps({
      conversations: { getById: vi.fn(async () => ({ gbConversationId: null })), setRouting: vi.fn() },
      maxAgeMs: 600_000,
      now: () => now,
    });
    const pending = { ...job({ attempts: 7 }), createdAt: t0 } as OutboxJob; // even many attempts: still waits
    const err = await makeGbClaim(early.d)(pending).catch((e) => e);
    expect(err).toBeInstanceOf(DeferJobError);
    expect(work(early.enqueue)).toEqual([]);
    expect(early.claimGuest).not.toHaveBeenCalled();
    // Past the maximum age: give up honestly — no send, the agent is told it was NOT sent.
    now = new Date(t0.getTime() + 600_001);
    await makeGbClaim(early.d)(pending);
    expect(work(early.enqueue)).toEqual([]);
    expect(early.send.mock.calls[0]![1]).toMatch(/NOT sent/);
  });

  it('L6: GB 404 "call identify first" is treated as identify-pending (deferred), not dead-lettered', async () => {
    x.claimGuest.mockRejectedValue(new GuidedBoostHttpError(404, 'no lead for this conversation: call identify first', false));
    const err = await makeGbClaim(x.d)(job()).catch((e) => e);
    expect(err).toBeInstanceOf(DeferJobError);
    expect(work(x.enqueue)).toEqual([]);
  });

  it('a GB outage older than maxAge stops retrying and tells the agent (no stale reply hours later)', async () => {
    const t0 = new Date('2026-12-22T10:00:00Z');
    const old = deps({ maxAgeMs: 60_000, now: () => new Date(t0.getTime() + 60_001) });
    old.claimGuest.mockRejectedValue(new GuidedBoostHttpError(503, 'down', true, undefined, 'guided_boost_unavailable'));
    await makeGbClaim(old.d)({ ...job(), createdAt: t0 } as OutboxJob);
    expect(work(old.enqueue)).toEqual([]);
    expect(old.send.mock.calls[0]![1]).toMatch(/NOT sent/);
  });

  it('a key-scope 403 incident is NOT mistaken for "you are not set up" (it pauses instead)', async () => {
    const scopeErr = new GuidedBoostHttpError(403, 'This key may not messaging', false, { error: 'This key may not messaging' }, 'guided_boost_scope');
    x.claimGuest.mockRejectedValue(scopeErr);
    await expect(makeGbClaim(x.d)(job())).rejects.toBe(scopeErr);
    expect(x.send).not.toHaveBeenCalled();
  });

  it('M6: a forwarded reply carries its sequence point (the claim time) for per-guest ordering', async () => {
    x.claimGuest.mockResolvedValue({ claimed: true, owner: { name: 'Sue', email: 'sue@hw.test' } });
    const createdAt = new Date('2026-12-22T10:00:00Z');
    await makeGbClaim(x.d)({ ...job(), createdAt } as OutboxJob);
    expect(x.enqueue).toHaveBeenCalledWith(expect.objectContaining({ payload: expect.objectContaining({ seqAt: createdAt.toISOString() }) }));
  });

  it('takeover (mode=take): claims with a reason, confirms to the agent, never forwards', async () => {
    // GB sends taken_from as a string naming the previous owner.
    x.claimGuest.mockResolvedValue({ claimed: true, owner: { name: 'Sue', email: 'sue@hw.test' }, takenFrom: 'Rafael', previousNotified: true });
    const takeJob = { payload: { ...payload, text: '/take mine from October', mode: 'take', reason: 'mine from October' }, attempts: 0 } as unknown as OutboxJob;
    await makeGbClaim(x.d)(takeJob);
    expect(x.claimGuest).toHaveBeenCalledWith(expect.objectContaining({ reason: 'mine from October' }));
    expect(work(x.enqueue)).toEqual([]); // a takeover is a command, not a forwarded message
    expect(x.send.mock.calls[0]![1]).toMatch(/you now have this guest/i);
    expect(x.send.mock.calls[0]![1]).toMatch(/taken from Rafael, who was notified/);
    // ownership persistence unchanged by the taken_from fix
    expect(x.d.conversations.setRouting).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ ownerEmail: 'sue@hw.test', assignmentState: 'assigned' }));
  });

  it('takeover with taken_from null: still confirms, just without naming anyone', async () => {
    x.claimGuest.mockResolvedValue({ claimed: true, owner: { name: 'Sue', email: 'sue@hw.test' }, takenFrom: null, previousNotified: false });
    const takeJob = { payload: { ...payload, mode: 'take', reason: 'mine' }, attempts: 0 } as unknown as OutboxJob;
    await makeGbClaim(x.d)(takeJob);
    expect(x.send.mock.calls[0]![1]).toMatch(/you now have this guest/i);
    expect(x.send.mock.calls[0]![1]).not.toMatch(/taken from/);
    expect(work(x.enqueue)).toEqual([]);
  });

  it('takeover with an empty reason still forces a reason to GB', async () => {
    x.claimGuest.mockResolvedValue({ claimed: true, owner: { name: 'Sue', email: 'sue@hw.test' } });
    const takeJob = { payload: { ...payload, mode: 'take', reason: '' }, attempts: 0 } as unknown as OutboxJob;
    await makeGbClaim(x.d)(takeJob);
    expect(x.claimGuest.mock.calls[0]![0].reason).toBeTruthy();
  });

  it('review fix: the primary agent whose email comes from GB discovery WAITS during a GB blip (not "get linked")', async () => {
    const prim = deps({
      agents: { findByChatId: vi.fn(async () => undefined) },
      agentChatId: '555', // the reply comes from the primary chat
      resolveAgentEmail: vi.fn(async () => undefined), // discovery fails: GB unreachable
    });
    const err = await makeGbClaim(prim.d)({ ...job(), createdAt: new Date() } as OutboxJob).catch((e) => e);
    expect(err).toBeInstanceOf(DeferJobError);
    expect(prim.send).not.toHaveBeenCalled(); // no misleading "ask an admin to link your chat"
    expect(work(prim.enqueue)).toEqual([]); // and still never forwarded unclaimed
  });

  // M7: a chat authorized only by the bootstrap allowlist (not a registry agent, not the primary) has
  // no agent_email, so no claim is possible — and therefore no send. It previously bypassed ownership.
  it('M7: does NOT forward when the agent cannot be identified, and tells the agent', async () => {
    const anon = deps({ agents: { findByChatId: vi.fn(async () => undefined) }, agentChatId: '999' /* reply chat 555 != primary */ });
    await makeGbClaim(anon.d)(job());
    expect(anon.claimGuest).not.toHaveBeenCalled();
    expect(work(anon.enqueue)).toEqual([]);
    expect(anon.send.mock.calls[0]![1]).toMatch(/NOT sent.*couldn't identify you/i);
  });

  // Live 2026-12-23: an unidentified agent was told to "ask an admin to link your chat". messaging.md
  // has agents link themselves: offer the share-number button (sign-up -> agent-link) instead.
  it('offers the sign-up button (not "ask an admin") when the agent cannot be identified', async () => {
    const sendContactRequest = vi.fn(async (_c: number | string, _t: string) => ({ messageId: 2 }));
    const anon = deps({ agents: { findByChatId: vi.fn(async () => undefined) }, agentChatId: '999' });
    anon.d.telegram = { send: anon.send, sendContactRequest };
    await makeGbClaim(anon.d)(job());
    expect(anon.claimGuest).not.toHaveBeenCalled();
    expect(work(anon.enqueue)).toEqual([]);
    expect(anon.send).not.toHaveBeenCalled();
    expect(sendContactRequest).toHaveBeenCalledTimes(1);
    const [chat, text] = sendContactRequest.mock.calls[0]!;
    expect(chat).toBe('555');
    expect(text).toMatch(/NOT sent/);
    expect(text).toMatch(/share your number/i);
    expect(text).not.toMatch(/ask an admin/i);
  });

  it('takeover by an unidentified agent also offers the sign-up button', async () => {
    const sendContactRequest = vi.fn(async (_c: number | string, _t: string) => ({ messageId: 2 }));
    const anon = deps({ agents: { findByChatId: vi.fn(async () => undefined) }, agentChatId: '999' });
    anon.d.telegram = { send: anon.send, sendContactRequest };
    await makeGbClaim(anon.d)({ payload: { ...payload, mode: 'take', reason: 'mine' }, attempts: 0 } as unknown as OutboxJob);
    expect(anon.claimGuest).not.toHaveBeenCalled();
    expect(sendContactRequest.mock.calls[0]![1]).toMatch(/Takeover not completed/);
    expect(sendContactRequest.mock.calls[0]![1]).not.toMatch(/ask an admin/i);
  });

  it('falls back to a plain notice if the keyboard is refused (e.g. not a private chat)', async () => {
    const sendContactRequest = vi.fn(async () => { throw new Error('400 Bad Request: keyboard not allowed'); });
    const anon = deps({ agents: { findByChatId: vi.fn(async () => undefined) }, agentChatId: '999' });
    anon.d.telegram = { send: anon.send, sendContactRequest };
    await makeGbClaim(anon.d)(job());
    expect(anon.send).toHaveBeenCalledTimes(1);
    expect(anon.send.mock.calls[0]![1]).toMatch(/NOT sent/);
    expect(work(anon.enqueue)).toEqual([]);
  });

  it('a Telegram incident while offering sign-up propagates (pauses), never silently drops the notice', async () => {
    const incident = Object.assign(new Error('401'), { incident: 'telegram_auth' });
    const sendContactRequest = vi.fn(async () => { throw incident; });
    const anon = deps({ agents: { findByChatId: vi.fn(async () => undefined) }, agentChatId: '999' });
    anon.d.telegram = { send: anon.send, sendContactRequest };
    await expect(makeGbClaim(anon.d)(job())).rejects.toBe(incident);
    expect(anon.send).not.toHaveBeenCalled();
  });
});
