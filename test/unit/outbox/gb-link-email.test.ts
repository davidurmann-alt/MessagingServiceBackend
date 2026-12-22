import { describe, it, expect, vi } from 'vitest';
import { makeGbLinkEmail, firstEmailIn, type GbLinkEmailPayload } from '../../../src/outbox/handlers/gb-link-email.js';
import type { OutboxJob } from '../../../src/outbox/repo.js';

const job = (payload: GbLinkEmailPayload, attempts = 0): OutboxJob => ({ payload, attempts } as unknown as OutboxJob);

function deps(convo: Record<string, unknown> | undefined, linkResult: unknown) {
  const send = vi.fn(async (_c: number | string, _t: string) => ({ messageId: 1 }));
  const setRouting = vi.fn(async (_id: string, _r: unknown, _exec?: unknown) => {});
  const getById = vi.fn(async () => convo);
  const linkEmail = vi.fn(async (_req: unknown) => linkResult);
  const findActiveChatIdsByEmails = vi.fn(async () => ['70007']);
  const enqueue = vi.fn(async (_job: { type: string; payload: any }, _exec?: unknown) => ({ id: 'n', inserted: true }));
  const TX = { tx: true };
  const transaction = vi.fn(async (fn: (tx: unknown) => Promise<void>) => fn(TX));
  return {
    d: { db: { transaction }, outbox: { enqueue }, conversations: { getById, setRouting }, agents: { findActiveChatIdsByEmails }, gb: { linkEmail }, telegram: { send } } as any,
    send, setRouting, linkEmail, findActiveChatIdsByEmails, enqueue, TX,
  };
}

const convo = { gbConversationId: 'gbc-1', ownerEmail: null, waPhone: '+15550001' };

describe('firstEmailIn', () => {
  it('extracts an address from free text', () => {
    expect(firstEmailIn('hi my email is Maya.L@example.org thanks')).toBe('Maya.L@example.org');
  });
  it('returns undefined when there is none', () => {
    expect(firstEmailIn('no address here')).toBeUndefined();
    expect(firstEmailIn(null)).toBeUndefined();
  });
});

describe('makeGbLinkEmail', () => {
  it('linked:true -> routes to the owner and notifies the agent (never the guest)', async () => {
    const x = deps(convo, { conversationId: 'gbc-1', linked: true, owner: { name: 'Latisha', email: 'latisha@hw.test' } });
    await makeGbLinkEmail(x.d)(job({ conversationId: 'conv-1', email: 'maya@x.org' }));
    expect(x.linkEmail).toHaveBeenCalledWith({ conversationId: 'gbc-1', email: 'maya@x.org' });
    // routing and the agent's notice commit together (a failed send can no longer lose the notice)
    expect(x.setRouting).toHaveBeenCalledWith('conv-1', expect.objectContaining({ ownerEmail: 'latisha@hw.test', assignmentState: 'assigned' }), x.TX);
    expect(x.findActiveChatIdsByEmails).toHaveBeenCalledWith(['latisha@hw.test']);
    const notice = x.enqueue.mock.calls.find((c) => c[0].type === 'telegram_notify')!;
    expect(notice[1]).toBe(x.TX);
    expect(notice[0].payload.chatId).toBe('70007');
    // the notice carries no lead/trip detail — only the phone + conv ref
    expect(notice[0].payload.text).not.toMatch(/trip|lead|booking|stage/i);
    expect(x.send).not.toHaveBeenCalled(); // never sent inline, never to the guest
  });

  it('L6: a GB 400 (address rejected) is dropped quietly — not retried, not dead-lettered', async () => {
    const x = deps(convo, undefined);
    x.linkEmail.mockRejectedValue(Object.assign(new Error('400'), { status: 400, retryable: false }));
    await expect(makeGbLinkEmail(x.d)(job({ conversationId: 'conv-1', email: 'bad@x' }))).resolves.toBeUndefined();
    expect(x.setRouting).not.toHaveBeenCalled();
    expect(x.enqueue).not.toHaveBeenCalled();
  });

  it('linked:false -> exposes nothing, changes nothing', async () => {
    const x = deps(convo, { conversationId: 'gbc-1', linked: false, owner: null });
    await makeGbLinkEmail(x.d)(job({ conversationId: 'conv-1', email: 'maya@x.org' }));
    expect(x.setRouting).not.toHaveBeenCalled();
    expect(x.send).not.toHaveBeenCalled();
    expect(x.enqueue).not.toHaveBeenCalled();
  });

  it('linked:true but no owner -> changes nothing (no identity proof from an email alone)', async () => {
    const x = deps(convo, { conversationId: 'gbc-1', linked: true, owner: null });
    await makeGbLinkEmail(x.d)(job({ conversationId: 'conv-1', email: 'maya@x.org' }));
    expect(x.setRouting).not.toHaveBeenCalled();
  });

  it('already-owned guest -> no GB call, no re-route', async () => {
    const x = deps({ ...convo, ownerEmail: 'sue@hw.test' }, { linked: true, owner: { name: 'X', email: 'x@y' } });
    await makeGbLinkEmail(x.d)(job({ conversationId: 'conv-1', email: 'maya@x.org' }));
    expect(x.linkEmail).not.toHaveBeenCalled();
    expect(x.setRouting).not.toHaveBeenCalled();
  });
});
