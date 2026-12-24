/**
 * Unit coverage for the messaging.md requirements completed on 2026-12-24:
 * travelling_now -> urgent recipients, atomic identify persistence, the unanswered alert, replyable +
 * relay-logged notices, best-effort relay logging, "the guest is taken" notices, and alert logging.
 */
import { describe, it, expect, vi } from 'vitest';
import { cardRecipients, makeGbIdentify } from '../../../src/outbox/handlers/gb-identify.js';
import { makeUnansweredCheck, type UnansweredCheckPayload } from '../../../src/outbox/handlers/unanswered-check.js';
import { makeTelegramNotify } from '../../../src/outbox/handlers/telegram-notify.js';
import { enqueueRelayLog, withRelayLog } from '../../../src/outbox/handlers/gb-relay-log.js';
import { makeGbClaim } from '../../../src/outbox/handlers/gb-claim.js';
import { TelegramAlerter } from '../../../src/alerting/telegram-alerter.js';
import type { Routing } from '../../../src/guidedboost/client.js';
import type { OutboxJob } from '../../../src/outbox/repo.js';

const r = (email: string, name = email.split('@')[0]!) => ({ agentEmail: email, name });
const routing = (over: Partial<Routing> = {}): Routing => ({
  to: 'owner', recipients: [r('sue@hw.test')], unanswered: null, urgent: { recipients: [] }, travellingNow: false, ...over,
});
const enqueueMock = () => vi.fn(async (_j: { type: string; idempotencyKey: string; payload: any; nextAttemptAt?: Date }) => ({ id: 'j', inserted: true }));

describe('cardRecipients (travelling_now -> urgent)', () => {
  it('without travelling_now: routing.recipients only, even if urgent recipients exist', () => {
    expect(cardRecipients(routing({ urgent: { recipients: [r('david@hw.test')] } }))).toEqual([r('sue@hw.test')]);
  });
  it('travelling_now: recipients + urgent recipients, deduped case-insensitively, recipients first', () => {
    const out = cardRecipients(routing({
      travellingNow: true,
      urgent: { recipients: [r('SUE@hw.test', 'Sue'), r('david@hw.test'), r('pablo@hw.test')] },
    }));
    expect(out!.map((a) => a.agentEmail)).toEqual(['sue@hw.test', 'david@hw.test', 'pablo@hw.test']);
  });
  it('no routing -> null (unchanged behaviour: identify without routing)', () => {
    expect(cardRecipients(undefined)).toBeNull();
  });
});

describe('gb_identify: atomic persistence and the unanswered schedule', () => {
  const identifyDeps = (result: Record<string, unknown>) => {
    const applyIdentify = vi.fn(async () => {});
    const setGbRefs = vi.fn();
    const setRouting = vi.fn();
    const enqueue = enqueueMock();
    const gb = { identifyGuest: vi.fn(async () => ({ gbPersonId: 'p', gbConversationId: 'gbc:HW', gbLeadId: 'lead-1', owner: null, ...result })) };
    return { d: { conversations: { applyIdentify, setGbRefs, setRouting }, gb, outbox: { enqueue } } as any, applyIdentify, setGbRefs, setRouting, enqueue };
  };
  const job = (createdAt = new Date('2026-12-24T10:00:00Z')) =>
    ({ payload: { conversationId: 'c1', messageId: 'm1', brand: 'HW', phone: '+1555', text: 'hi' }, createdAt, attempts: 0 } as unknown as OutboxJob);

  it('writes GB refs and routing in ONE call (no window where identify looks done without routing)', async () => {
    const x = identifyDeps({ owner: { name: 'Sue', email: 'sue@hw.test' }, routing: routing() });
    await makeGbIdentify(x.d)(job());
    expect(x.applyIdentify).toHaveBeenCalledTimes(1);
    expect(x.applyIdentify).toHaveBeenCalledWith(
      'c1',
      { gbPersonId: 'p', gbConversationId: 'gbc:HW', latestGbLeadId: 'lead-1' },
      expect.objectContaining({ ownerEmail: 'sue@hw.test', routingTo: 'owner', routingRecipients: [r('sue@hw.test')] }),
    );
    expect(x.setGbRefs).not.toHaveBeenCalled();
    expect(x.setRouting).not.toHaveBeenCalled();
  });

  it('routing.unanswered -> one unanswered_check due after_minutes after the message, with name/owner/crm link', async () => {
    const x = identifyDeps({
      owner: { name: 'Sue', email: 'sue@hw.test' },
      guestFirstName: 'Maya',
      lead: { leadId: 'lead-1', crmUrl: 'https://crm/leads/1' },
      routing: routing({ unanswered: { afterMinutes: 960, tell: [r('david@hw.test'), r('pablo@hw.test')] } }),
    });
    await makeGbIdentify(x.d)(job());
    const check = x.enqueue.mock.calls.map((c) => c[0]).find((j) => j.type === 'unanswered_check')!;
    expect(check.idempotencyKey).toBe('unanswered:m1');
    expect(check.nextAttemptAt!.toISOString()).toBe('2026-12-25T02:00:00.000Z'); // +16h
    expect(check.payload).toEqual({
      conversationId: 'c1', messageId: 'm1', tell: [r('david@hw.test'), r('pablo@hw.test')],
      guestFirstName: 'Maya', ownerName: 'Sue', crmUrl: 'https://crm/leads/1',
    });
  });

  it('no unanswered_check without routing.unanswered, or with nobody to tell', async () => {
    for (const unanswered of [null, { afterMinutes: 960, tell: [] }]) {
      const x = identifyDeps({ routing: routing({ unanswered }) });
      await makeGbIdentify(x.d)(job());
      expect(x.enqueue.mock.calls.some((c) => c[0].type === 'unanswered_check')).toBe(false);
    }
  });
});

describe('unanswered_check', () => {
  const payload: UnansweredCheckPayload = {
    conversationId: 'c1', messageId: 'm1', tell: [r('david@hw.test'), r('pablo@hw.test')], guestFirstName: 'Maya', ownerName: 'Sue', crmUrl: 'https://crm/leads/1',
  };
  const deps = (o: { msgAt?: Date | null; lastReply?: Date | null; chats?: string[] } = {}) => {
    const enqueue = enqueueMock();
    const d = {
      messages: {
        getById: vi.fn(async () => (o.msgAt === null ? undefined : { createdAt: o.msgAt ?? new Date('2026-12-24T10:00:00Z') })),
        latestAgentReplyAt: vi.fn(async () => o.lastReply ?? null),
      },
      agents: { findActiveChatIdsByEmails: vi.fn(async () => o.chats ?? ['555', '7003']) },
      outbox: { enqueue },
    } as any;
    return { d, enqueue };
  };
  const run = (d: any) => makeUnansweredCheck(d)({ payload } as unknown as OutboxJob);

  it('unanswered -> one alert per tell chat, with first name, owner and the CRM link; not replyable', async () => {
    const x = deps();
    await run(x.d);
    const notices = x.enqueue.mock.calls.map((c) => c[0]);
    expect(notices.map((n) => n.payload.chatId)).toEqual(['555', '7003']);
    expect(notices[0]!.payload.text).toMatch(/unanswered — Maya, Sue's guest\.\nhttps:\/\/crm\/leads\/1/);
    expect(notices[0]!.payload).toMatchObject({ purpose: 'unanswered_alert', logKind: 'alert', conversationId: 'c1' });
    expect(notices[0]!.payload.replyable).toBeUndefined();
  });

  it('answered after the message -> nothing', async () => {
    const x = deps({ lastReply: new Date('2026-12-24T11:00:00Z') });
    await run(x.d);
    expect(x.enqueue).not.toHaveBeenCalled();
  });

  it('a reply BEFORE the message does not count as answering it', async () => {
    const x = deps({ lastReply: new Date('2026-12-24T09:00:00Z') });
    await run(x.d);
    expect(x.enqueue).toHaveBeenCalledTimes(2);
  });

  it('"not repeated": the key is the conversation + last reply, shared by every message in one unanswered stretch', async () => {
    const a = deps({ lastReply: new Date('2026-12-24T09:00:00Z') });
    await run(a.d);
    const b = deps({ lastReply: new Date('2026-12-24T09:00:00Z'), msgAt: new Date('2026-12-24T10:30:00Z') });
    await run(b.d);
    expect(a.enqueue.mock.calls[0]![0].idempotencyKey).toBe(b.enqueue.mock.calls[0]![0].idempotencyKey);
    const c = deps({ lastReply: new Date('2026-12-24T12:00:00Z'), msgAt: new Date('2026-12-24T13:00:00Z') });
    await run(c.d);
    expect(c.enqueue.mock.calls[0]![0].idempotencyKey).not.toBe(a.enqueue.mock.calls[0]![0].idempotencyKey);
  });

  it('nobody in tell has a chat, or the message is gone -> nothing, no error', async () => {
    const noChats = deps({ chats: [] });
    await run(noChats.d);
    expect(noChats.enqueue).not.toHaveBeenCalled();
    const gone = deps({ msgAt: null });
    await run(gone.d);
    expect(gone.enqueue).not.toHaveBeenCalled();
  });
});

describe('telegram_notify: replyable mapping and relay log', () => {
  const notify = (payload: Record<string, unknown>, o: { relayLogFails?: boolean } = {}) => {
    const send = vi.fn(async () => ({ messageId: 77 }));
    const insert = vi.fn(async () => {});
    const enqueue = vi.fn(async () => { if (o.relayLogFails) throw new Error('db down'); return { id: 'x', inserted: true }; });
    const h = makeTelegramNotify({ telegram: { send, editMessage: vi.fn() } as any, relays: { insert }, outbox: { enqueue } as any });
    return { run: () => h({ payload } as unknown as OutboxJob), send, insert, enqueue };
  };

  it('a replyable notice is mapped like a card, so the recipient claims by answering it', async () => {
    const x = notify({ chatId: '7003', text: 'handover', purpose: 'release_handover', conversationId: 'c1', replyable: true, logKind: 'release' });
    await x.run();
    expect(x.insert).toHaveBeenCalledWith({ telegramChatId: '7003', telegramMessageId: '77', conversationId: 'c1', kind: 'relay' });
    expect(x.enqueue).toHaveBeenCalledWith(expect.objectContaining({
      type: 'gb_relay_log', idempotencyKey: 'relaylog:to:7003:77',
      payload: expect.objectContaining({ direction: 'to_agent', kind: 'release', conversationId: 'c1', text: 'handover' }),
    }), undefined);
  });

  it('an ordinary notice is not mapped, and is logged as kind "notice" by default', async () => {
    const x = notify({ chatId: '7003', text: 'released', purpose: 'release_confirm' });
    await x.run();
    expect(x.insert).not.toHaveBeenCalled();
    expect((x.enqueue.mock.calls[0] as any)[0].payload.kind).toBe('notice');
  });

  it('a relay-log enqueue failure never fails the (already delivered) notice', async () => {
    const x = notify({ chatId: '7003', text: 'hi', purpose: 'p' }, { relayLogFails: true });
    await expect(x.run()).resolves.toBeUndefined();
    expect(x.send).toHaveBeenCalledTimes(1);
  });
});

describe('relay-log helpers are best-effort', () => {
  it('enqueueRelayLog swallows an enqueue failure and reports it', async () => {
    const onError = vi.fn();
    await enqueueRelayLog({ enqueue: vi.fn(async () => { throw new Error('boom'); }) } as any,
      { chatId: 1, direction: 'to_agent', messageId: 2, kind: 'alert' }, { onError });
    expect(onError).toHaveBeenCalledTimes(1);
  });
  it('withRelayLog returns the delivery result and logs each send (and contact request)', async () => {
    const enqueue = vi.fn(async () => ({ id: 'x', inserted: true }));
    const tg = withRelayLog(
      { send: vi.fn(async () => ({ messageId: 5 })), sendContactRequest: vi.fn(async () => ({ messageId: 6 })) },
      { enqueue } as any, { kind: 'claim', conversationId: 'c1' },
    );
    expect(await tg.send(9, 'a')).toEqual({ messageId: 5 });
    expect(await tg.sendContactRequest!(9, 'b')).toEqual({ messageId: 6 });
    expect(enqueue.mock.calls.map((c: any) => c[0].idempotencyKey)).toEqual(['relaylog:to:9:5', 'relaylog:to:9:6']);
  });
  it('a send failure propagates (the caller retries) and logs nothing', async () => {
    const enqueue = vi.fn();
    const tg = withRelayLog({ send: vi.fn(async () => { throw new Error('tg down'); }) }, { enqueue } as any, { kind: 'notice' });
    await expect(tg.send(1, 'x')).rejects.toThrow('tg down');
    expect(enqueue).not.toHaveBeenCalled();
  });
});

describe('gb_claim: "tell the others the guest is taken"', () => {
  const claimDeps = (claim: Record<string, unknown>, holders = ['555', '7001', '7002']) => {
    const enqueue = enqueueMock();
    return {
      enqueue,
      d: {
        conversations: { getById: vi.fn(async () => ({ gbConversationId: 'gbc:HW', latestGbLeadId: 'l1' })), setRouting: vi.fn() },
        gb: { claimGuest: vi.fn(async () => claim) },
        outbox: { enqueue },
        telegram: { send: vi.fn(async () => ({ messageId: 1 })) },
        agents: { findByChatId: vi.fn(async () => ({ active: true, agentEmail: 'sue@hw.test' })) },
        relays: { chatsWithCard: vi.fn(async () => holders) },
        agentChatId: '555',
      } as any,
    };
  };
  const job = { id: 'job-9', payload: { conversationId: 'c1', text: 'hi', replyChatId: '7001', telegramMessageId: '3' }, attempts: 0 } as unknown as OutboxJob;
  const taken = (enqueue: ReturnType<typeof enqueueMock>) =>
    enqueue.mock.calls.map((c) => c[0]).filter((j) => j.type === 'telegram_notify' && j.payload.purpose === 'claim_taken');

  it('a fresh win tells every OTHER card holder (not the winner), once per job', async () => {
    const x = claimDeps({ claimed: true, owner: { name: 'Sue', email: 'sue@hw.test' } });
    await makeGbClaim(x.d)(job);
    const t = taken(x.enqueue);
    expect(t.map((j) => j.payload.chatId)).toEqual(['555', '7002']);
    expect(t[0]!.payload.text).toBe('✅ Sue has this guest now — no need to reply.');
    expect(t[0]!.idempotencyKey).toBe('notify:claim:job-9:taken:555');
  });
  it('"already" (the owner again) tells nobody', async () => {
    const x = claimDeps({ claimed: true, already: true, owner: { name: 'Sue', email: 'sue@hw.test' } });
    await makeGbClaim(x.d)(job);
    expect(taken(x.enqueue)).toEqual([]);
  });
  it('a lost claim (409) tells nobody else', async () => {
    const x = claimDeps({ claimed: false, why: 'owned', owner: { name: 'Raf', email: 'raf@hw.test' } });
    await makeGbClaim(x.d)(job);
    expect(taken(x.enqueue)).toEqual([]);
  });
});

describe('alerts are relay-logged without ever affecting the alert', () => {
  it('onSent receives the delivered alert; a failing hook is swallowed', async () => {
    const onSent = vi.fn(async () => { throw new Error('db down'); });
    const alerter = new TelegramAlerter({ send: vi.fn(async () => ({ messageId: 12 })) }, '555', undefined, onSent);
    await expect(alerter.alert('dead job')).resolves.toBeUndefined();
    expect(onSent).toHaveBeenCalledWith('555', 12, 'dead job');
  });
});
