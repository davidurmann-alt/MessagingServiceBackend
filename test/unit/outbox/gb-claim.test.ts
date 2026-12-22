import { describe, it, expect, vi, beforeEach } from 'vitest';
import { makeGbClaim, type GbClaimPayload } from '../../../src/outbox/handlers/gb-claim.js';
import type { OutboxJob } from '../../../src/outbox/repo.js';
import { GuidedBoostHttpError } from '../../../src/guidedboost/http-client.js';

const payload: GbClaimPayload = { conversationId: 'conv-1', text: 'hi guest', replyChatId: '555', telegramMessageId: '42' };
const job = (over: Partial<OutboxJob> = {}): OutboxJob => ({ payload, attempts: 0, ...over } as unknown as OutboxJob);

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
    expect(x.enqueue).not.toHaveBeenCalled();
    expect(x.send).toHaveBeenCalledOnce();
    expect(x.send.mock.calls[0]![1]).toMatch(/Latisha/);
  });

  it('on 403: does NOT forward, tells the agent they are not set up', async () => {
    x.claimGuest.mockRejectedValue(new GuidedBoostHttpError(403, 'forbidden', false));
    await makeGbClaim(x.d)(job());
    expect(x.enqueue).not.toHaveBeenCalled();
    expect(x.send.mock.calls[0]![1]).toMatch(/not set up/i);
  });

  it('on 5xx: rethrows so the outbox retries (reply never dropped)', async () => {
    x.claimGuest.mockRejectedValue(new GuidedBoostHttpError(503, 'boom', true));
    await expect(makeGbClaim(x.d)(job())).rejects.toBeInstanceOf(GuidedBoostHttpError);
    expect(x.enqueue).not.toHaveBeenCalled();
    expect(x.send).not.toHaveBeenCalled();
  });

  it('waits (throws) while identify has not resolved the GB conversation, then forwards after the window', async () => {
    const early = deps({ conversations: { getById: vi.fn(async () => ({ gbConversationId: null })), setRouting: vi.fn() } });
    await expect(makeGbClaim(early.d)(job({ attempts: 0 }))).rejects.toThrow(/not resolved/);
    expect(early.enqueue).not.toHaveBeenCalled();
    // after the retry window, forward best-effort (don't drop an authorized agent's reply)
    await makeGbClaim(early.d)(job({ attempts: 3 }));
    expect(early.enqueue).toHaveBeenCalledWith(expect.objectContaining({ type: 'wa_send_outbound' }));
  });

  it('takeover (mode=take): claims with a reason, confirms to the agent, never forwards', async () => {
    // GB sends taken_from as a string naming the previous owner.
    x.claimGuest.mockResolvedValue({ claimed: true, owner: { name: 'Sue', email: 'sue@hw.test' }, takenFrom: 'Rafael', previousNotified: true });
    const takeJob = { payload: { ...payload, text: '/take mine from October', mode: 'take', reason: 'mine from October' }, attempts: 0 } as unknown as OutboxJob;
    await makeGbClaim(x.d)(takeJob);
    expect(x.claimGuest).toHaveBeenCalledWith(expect.objectContaining({ reason: 'mine from October' }));
    expect(x.enqueue).not.toHaveBeenCalled(); // a takeover is a command, not a forwarded message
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
    expect(x.enqueue).not.toHaveBeenCalled();
  });

  it('takeover with an empty reason still forces a reason to GB', async () => {
    x.claimGuest.mockResolvedValue({ claimed: true, owner: { name: 'Sue', email: 'sue@hw.test' } });
    const takeJob = { payload: { ...payload, mode: 'take', reason: '' }, attempts: 0 } as unknown as OutboxJob;
    await makeGbClaim(x.d)(takeJob);
    expect(x.claimGuest.mock.calls[0]![0].reason).toBeTruthy();
  });

  it('forwards without claiming when the agent email cannot be resolved', async () => {
    const anon = deps({ agents: { findByChatId: vi.fn(async () => undefined) }, agentChatId: '999' /* reply chat 555 != primary */ });
    await makeGbClaim(anon.d)(job());
    expect(anon.claimGuest).not.toHaveBeenCalled();
    expect(anon.enqueue).toHaveBeenCalledWith(expect.objectContaining({ type: 'wa_send_outbound' }));
  });
});
