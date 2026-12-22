import { describe, it, expect, vi, beforeEach } from 'vitest';
import { makeGbRelease, type GbReleasePayload } from '../../../src/outbox/handlers/gb-release.js';
import type { OutboxJob } from '../../../src/outbox/repo.js';
import { GuidedBoostHttpError } from '../../../src/guidedboost/http-client.js';

const base: GbReleasePayload = { conversationId: 'conv-1', note: "Rafael's guest", replyChatId: '555', telegramMessageId: '42' };
const job = (payload: Partial<GbReleasePayload> = {}, attempts = 0): OutboxJob =>
  ({ payload: { ...base, ...payload }, attempts } as unknown as OutboxJob);

function deps(over: Record<string, unknown> = {}) {
  const send = vi.fn(async (_c: number | string, _t: string) => ({ messageId: 900 }));
  const setRouting = vi.fn(async (_id: string, _r: unknown, _exec?: unknown) => {});
  const insertPendingRelease = vi.fn(async () => {});
  const getById = vi.fn(async () => ({ gbConversationId: 'gbc-1', latestGbLeadId: 'l1', ownerEmail: 'sue@hw.test', waPhone: '+15550001' }));
  const releaseGuest = vi.fn();
  const findActiveChatIdsByEmails = vi.fn(async () => ['70007']);
  const findByChatId = vi.fn(async () => ({ active: true, agentEmail: 'sue@hw.test' }));
  const enqueue = vi.fn(async (_job: { type: string; payload: any; idempotencyKey?: string }, _exec?: unknown) => ({ id: 'n', inserted: true }));
  const TX = { tx: true };
  const transaction = vi.fn(async (fn: (tx: unknown) => Promise<void>) => fn(TX));
  return {
    d: {
      db: { transaction },
      outbox: { enqueue },
      conversations: { getById, setRouting },
      relays: { insertPendingRelease },
      agents: { findActiveChatIdsByEmails, findByChatId },
      gb: { releaseGuest },
      telegram: { send },
      agentChatId: '555',
      ...over,
    } as any,
    send, setRouting, insertPendingRelease, getById, releaseGuest, findActiveChatIdsByEmails, enqueue, transaction, TX,
  };
}
const notices = (x: ReturnType<typeof deps>) =>
  x.enqueue.mock.calls.filter((c) => c[0].type === 'telegram_notify').map((c) => ({ ...c[0].payload, key: c[0].idempotencyKey, exec: c[1] }));

describe('makeGbRelease', () => {
  let x: ReturnType<typeof deps>;
  beforeEach(() => { x = deps(); });

  it('first call (no hint): GB asks, we prompt the agent and store a pending_release', async () => {
    x.releaseGuest.mockResolvedValue({ released: false, ask: { question: 'Whose guest?', answers: ['guest_email', 'to_agent_email', 'unknown'], agents: [{ agentEmail: 'rafael@hw.test', name: 'Rafael' }] } });
    await makeGbRelease(x.d)(job());
    expect(x.releaseGuest).toHaveBeenCalledWith(expect.objectContaining({ conversationId: 'gbc-1', agentEmail: 'sue@hw.test', note: "Rafael's guest" }));
    expect(x.releaseGuest.mock.calls[0]![0]).not.toHaveProperty('guestEmail');
    expect(x.send.mock.calls[0]![1]).toMatch(/Whose guest/);
    expect(x.send.mock.calls[0]![1]).toMatch(/Rafael/);
    expect(x.insertPendingRelease).toHaveBeenCalledWith(expect.objectContaining({
      conversationId: 'conv-1', note: "Rafael's guest", telegramMessageId: '900',
      agents: [{ agentEmail: 'rafael@hw.test', name: 'Rafael' }],
    }));
    expect(x.setRouting).not.toHaveBeenCalled();
  });

  it('M3: released to owner -> routing + confirmation + handover commit in ONE transaction; nothing sent inline', async () => {
    x.releaseGuest.mockResolvedValue({ released: true, to: 'owner', owner: { name: 'Rafael', email: 'rafael@hw.test' }, note: 'x', routing: { to: 'owner', recipients: [{ agentEmail: 'rafael@hw.test', name: 'Rafael' }] } });
    await makeGbRelease(x.d)({ ...job({ guestEmail: 'maya@x.org' }), id: 'job-1' } as OutboxJob);
    expect(x.releaseGuest).toHaveBeenCalledWith(expect.objectContaining({ guestEmail: 'maya@x.org' }));
    expect(x.transaction).toHaveBeenCalledTimes(1);
    // ownership written inside the transaction
    expect(x.setRouting).toHaveBeenCalledWith('conv-1', expect.objectContaining({ ownerEmail: 'rafael@hw.test', assignmentState: 'assigned' }), x.TX);
    expect(x.findActiveChatIdsByEmails).toHaveBeenCalledWith(['rafael@hw.test']);
    // one durable notice per recipient, all in the same transaction; NOTHING sent directly
    const n = notices(x);
    expect(n).toHaveLength(2);
    expect(n.every((m) => m.exec === x.TX)).toBe(true);
    expect(n.find((m) => m.chatId === '555')!.text).toMatch(/Released\. Sent to the guest's own agent/);
    expect(n.find((m) => m.chatId === '70007')!.text).toMatch(/handed to you — Rafael's guest/);
    expect(new Set(n.map((m) => m.key)).size).toBe(2); // distinct idempotency keys per recipient
    expect(x.send).not.toHaveBeenCalled();
  });

  it('answer unknown -> released to pool, ownership cleared, releasing agent notified durably', async () => {
    x.releaseGuest.mockResolvedValue({ released: true, to: 'pool', owner: null, routing: { to: 'brand_agents', recipients: [] } });
    await makeGbRelease(x.d)(job({ unknown: true }));
    expect(x.setRouting).toHaveBeenCalledWith('conv-1', expect.objectContaining({ ownerEmail: null, assignmentState: 'unassigned' }), x.TX);
    expect(notices(x).map((m) => m.text)).toEqual([expect.stringMatching(/Back to the team/i)]);
  });

  it('L7: a stale local owner does not block — Guided Boost decides who may release', async () => {
    // Local cache says someone else owns the guest; GB is still asked (it may be stale) ...
    const other = deps({ conversations: { getById: vi.fn(async () => ({ gbConversationId: 'gbc-1', ownerEmail: 'someone-else@hw.test', waPhone: '+1' })), setRouting: vi.fn() } });
    other.releaseGuest.mockResolvedValue({ released: false, ask: { question: 'Whose guest?', answers: ['unknown'], agents: [] } });
    await makeGbRelease(other.d)(job());
    expect(other.releaseGuest).toHaveBeenCalledTimes(1);
    // ... and when GB says no, that is what the agent hears.
    const refused = deps({ conversations: { getById: vi.fn(async () => ({ gbConversationId: 'gbc-1', ownerEmail: 'someone-else@hw.test', waPhone: '+1' })), setRouting: vi.fn() } });
    refused.releaseGuest.mockRejectedValue(new GuidedBoostHttpError(409, 'conflict', false));
    await makeGbRelease(refused.d)(job());
    expect(refused.send.mock.calls[0]![1]).toMatch(/not the owner/i);
  });

  it('R5 finding: GB\'s undocumented release 403 ("is not an agent") tells the agent instead of dead-lettering silently', async () => {
    x.releaseGuest.mockRejectedValue(new GuidedBoostHttpError(403, 'x', false, { error: 'sue@hw.test is not an agent' }));
    await makeGbRelease(x.d)(job());
    expect(x.send.mock.calls[0]![1]).toMatch(/not set up as an agent/);
    expect(x.setRouting).not.toHaveBeenCalled();
  });

  it('a key-scope 403 on release is an incident: it pauses (rethrown), the agent is not misinformed', async () => {
    const scope = new GuidedBoostHttpError(403, 'x', false, { error: 'This key may not messaging' }, 'guided_boost_scope');
    x.releaseGuest.mockRejectedValue(scope);
    await expect(makeGbRelease(x.d)(job())).rejects.toBe(scope);
    expect(x.send).not.toHaveBeenCalled();
  });

  it('409 on a retry -> tells the agent the release may already have gone through (not a false failure)', async () => {
    x.releaseGuest.mockRejectedValue(new GuidedBoostHttpError(409, 'conflict', false));
    await makeGbRelease(x.d)(job({}, 2));
    expect(x.send.mock.calls[0]![1]).toMatch(/may already have gone through/);
  });

  it('400 -> reports the reason, does not retry', async () => {
    x.releaseGuest.mockRejectedValue(new GuidedBoostHttpError(400, 'bad', false, { error: 'note required' }));
    await makeGbRelease(x.d)(job());
    expect(x.send.mock.calls[0]![1]).toMatch(/note required/);
  });

  it('409 -> tells the agent they are not the owner / a call is booked', async () => {
    x.releaseGuest.mockRejectedValue(new GuidedBoostHttpError(409, 'conflict', false));
    await makeGbRelease(x.d)(job());
    expect(x.send.mock.calls[0]![1]).toMatch(/not the owner|booked call/i);
  });

  it('5xx -> rethrows so the outbox retries', async () => {
    x.releaseGuest.mockRejectedValue(new GuidedBoostHttpError(503, 'down', true));
    await expect(makeGbRelease(x.d)(job())).rejects.toBeInstanceOf(GuidedBoostHttpError);
  });

  it('waits for identify before releasing (gb conversation unresolved)', async () => {
    const early = deps({ conversations: { getById: vi.fn(async () => ({ gbConversationId: null, waPhone: '+1' })), setRouting: vi.fn() } });
    await expect(makeGbRelease(early.d)(job({}, 0))).rejects.toThrow(/not resolved/);
    expect(early.releaseGuest).not.toHaveBeenCalled();
  });
});
