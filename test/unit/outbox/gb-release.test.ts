import { describe, it, expect, vi, beforeEach } from 'vitest';
import { makeGbRelease, type GbReleasePayload } from '../../../src/outbox/handlers/gb-release.js';
import type { OutboxJob } from '../../../src/outbox/repo.js';
import { GuidedBoostHttpError } from '../../../src/guidedboost/http-client.js';

const base: GbReleasePayload = { conversationId: 'conv-1', note: "Rafael's guest", replyChatId: '555', telegramMessageId: '42' };
const job = (payload: Partial<GbReleasePayload> = {}, attempts = 0): OutboxJob =>
  ({ payload: { ...base, ...payload }, attempts } as unknown as OutboxJob);

function deps(over: Record<string, unknown> = {}) {
  const send = vi.fn(async (_c: number | string, _t: string) => ({ messageId: 900 }));
  const setRouting = vi.fn(async () => {});
  const insertPendingRelease = vi.fn(async () => {});
  const getById = vi.fn(async () => ({ gbConversationId: 'gbc-1', latestGbLeadId: 'l1', ownerEmail: 'sue@hw.test', waPhone: '+15550001' }));
  const releaseGuest = vi.fn();
  const findActiveChatIdsByEmails = vi.fn(async () => ['70007']);
  const findByChatId = vi.fn(async () => ({ active: true, agentEmail: 'sue@hw.test' }));
  return {
    d: {
      conversations: { getById, setRouting },
      relays: { insertPendingRelease },
      agents: { findActiveChatIdsByEmails, findByChatId },
      gb: { releaseGuest },
      telegram: { send },
      agentChatId: '555',
      ...over,
    } as any,
    send, setRouting, insertPendingRelease, getById, releaseGuest, findActiveChatIdsByEmails,
  };
}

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

  it('answer guest_email -> released to owner, routed to the owner chat, local ownership updated', async () => {
    x.releaseGuest.mockResolvedValue({ released: true, to: 'owner', owner: { name: 'Rafael', email: 'rafael@hw.test' }, note: 'x', routing: { to: 'owner', recipients: [{ agentEmail: 'rafael@hw.test', name: 'Rafael' }] } });
    await makeGbRelease(x.d)(job({ guestEmail: 'maya@x.org' }));
    expect(x.releaseGuest).toHaveBeenCalledWith(expect.objectContaining({ guestEmail: 'maya@x.org' }));
    expect(x.setRouting).toHaveBeenCalledWith('conv-1', expect.objectContaining({ ownerEmail: 'rafael@hw.test', assignmentState: 'assigned' }));
    expect(x.findActiveChatIdsByEmails).toHaveBeenCalledWith(['rafael@hw.test']);
    // one message to the releasing agent + one handover to the new owner's chat
    expect(x.send).toHaveBeenCalledTimes(2);
    expect(x.send.mock.calls.some((c) => String(c[1]).includes("Rafael's guest") || /handed to you/i.test(String(c[1])))).toBe(true);
  });

  it('answer unknown -> released to pool, ownership cleared', async () => {
    x.releaseGuest.mockResolvedValue({ released: true, to: 'pool', owner: null, routing: { to: 'brand_agents', recipients: [] } });
    await makeGbRelease(x.d)(job({ unknown: true }));
    expect(x.setRouting).toHaveBeenCalledWith('conv-1', expect.objectContaining({ ownerEmail: null, assignmentState: 'unassigned' }));
    expect(x.send.mock.calls[0]![1]).toMatch(/Back to the team/i);
  });

  it('only the current owner can release (local guard, no GB call)', async () => {
    const other = deps({ conversations: { getById: vi.fn(async () => ({ gbConversationId: 'gbc-1', ownerEmail: 'someone-else@hw.test', waPhone: '+1' })), setRouting: vi.fn() } });
    await makeGbRelease(other.d)(job());
    expect(other.releaseGuest).not.toHaveBeenCalled();
    expect(other.send.mock.calls[0]![1]).toMatch(/only the agent who currently has this guest/i);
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
