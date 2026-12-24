import { describe, it, expect, vi, beforeEach } from 'vitest';
import { handleTelegramReply, type TelegramReplyDeps } from '../../../src/usecases/handle-telegram-reply.js';
import type { TelegramInbound } from '../../../src/providers/telegram/types.js';
import type { ConversationSummary } from '../../../src/guidedboost/client.js';

function makeDeps(over: Record<string, unknown> = {}) {
  const send = vi.fn(async (_c: number | string, _t: string) => ({ messageId: 1 }));
  const enqueue = vi.fn(async (_job: { type: string; payload: unknown; idempotencyKey?: string }) => ({ id: 'x', inserted: true }));
  const findByTelegramMessage = vi.fn(async () => ({ conversationId: 'conv-1', kind: 'relay', draftText: null }));
  const listConversations = vi.fn(async (_q: unknown): Promise<ConversationSummary[]> => []);
  const findByChatId = vi.fn(async () => ({ active: true, agentEmail: 'sue@hw.test' }));
  const d = {
    provider: { send },
    conversationsRepo: { mostRecentByLastInbound: vi.fn(async () => null) },
    relaysRepo: { findByTelegramMessage, insertPendingConfirm: vi.fn() },
    outboxRepo: { enqueue },
    gb: { listConversations },
    agents: { findByChatId },
    agentChatId: '555',
    ...over,
  } as unknown as TelegramReplyDeps;
  return { d, send, enqueue, findByTelegramMessage, listConversations, findByChatId };
}

const reply = (text: string, over: Partial<TelegramInbound> = {}): TelegramInbound =>
  ({ chatId: 555, messageId: 10, text, ...over });

describe('handleTelegramReply — message without a reply target (H1)', () => {
  it('sends only the instruction and never looks up, proposes or stores any guest', async () => {
    const mostRecent = vi.fn(async () => ({ id: 'other-agents-guest', waPhone: '+15559990000', brand: 'HW' }));
    const insertPendingConfirm = vi.fn();
    const x = makeDeps({
      conversationsRepo: { mostRecentByLastInbound: mostRecent },
      relaysRepo: { findByTelegramMessage: vi.fn(), insertPendingConfirm },
    });
    await handleTelegramReply(x.d, reply('can you check this?')); // no replyToMessageId
    expect(x.send).toHaveBeenCalledTimes(1);
    expect(x.send.mock.calls[0]![1]).toBe("Reply to a guest's message card to send a response.");
    expect(x.send.mock.calls[0]![1]).not.toMatch(/15559990000|HW|can you check this/);
    expect(mostRecent).not.toHaveBeenCalled(); // the cross-agent lookup is gone
    expect(insertPendingConfirm).not.toHaveBeenCalled();
    // Nothing is queued except the relay-log record of the exchange (no claim, send or release).
    expect(x.enqueue.mock.calls.map((c) => (c[0] as any).type).filter((t: string) => t !== 'gb_relay_log')).toEqual([]);
  });

  it('commands are still routed as commands, not as the instruction', async () => {
    for (const cmd of ['/mine', '/unassigned', '/awaiting']) {
      const x = makeDeps({ agents: { findByChatId: vi.fn(async () => ({ active: true, isAdmin: true, agentEmail: 'boss@hw.test' })) } });
      await handleTelegramReply(x.d, reply(cmd));
      expect(x.listConversations).toHaveBeenCalledTimes(1);
      expect(x.send.mock.calls[0]![1]).not.toBe("Reply to a guest's message card to send a response.");
    }
  });
});

describe('handleTelegramReply commands', () => {
  let x: ReturnType<typeof makeDeps>;
  beforeEach(() => { x = makeDeps(); });

  it('/mine lists the resolved agent\'s guests', async () => {
    x.listConversations.mockResolvedValue([
      { conversationId: 'c1', guestFirstName: 'Maya', tripOfInterest: 'EBC', awaitingReply: true, waitingMinutes: 95 },
    ]);
    await handleTelegramReply(x.d, reply('/mine'));
    expect(x.listConversations).toHaveBeenCalledWith({ agentEmail: 'sue@hw.test' });
    expect(x.send.mock.calls[0]![1]).toMatch(/Maya/);
    // Only relay-log records: the agent's command and the bot's answer (messaging.md "The relay log").
    const jobs = x.enqueue.mock.calls.map((c) => c[0] as any);
    expect(jobs.every((j) => j.type === 'gb_relay_log')).toBe(true);
    expect(jobs.map((j) => [j.payload.direction, j.payload.kind]).sort()).toEqual([['from_agent', 'command'], ['to_agent', 'command']]);
    expect(jobs.find((j) => j.payload.direction === 'from_agent').payload.text).toBe('/mine');
  });

  it('/mine with no identifiable agent asks to be linked', async () => {
    const d = makeDeps({ agents: { findByChatId: vi.fn(async () => undefined) }, agentChatId: '999' });
    await handleTelegramReply(d.d, reply('/mine'));
    expect(d.listConversations).not.toHaveBeenCalled();
    expect(d.send.mock.calls[0]![1]).toMatch(/identify you as an agent/i);
  });

  it('/take on a card enqueues a takeover claim with the reason', async () => {
    await handleTelegramReply(x.d, reply('/take mine from Oct', { replyToMessageId: 100 }));
    const payload = x.enqueue.mock.calls.find((c) => (c[0] as any).type === 'gb_claim')![0] as any;
    expect(payload.payload).toMatchObject({ mode: 'take', reason: 'mine from Oct', conversationId: 'conv-1' });
  });

  it('an ordinary reply on a card enqueues a plain claim (no takeover)', async () => {
    await handleTelegramReply(x.d, reply('hello guest', { replyToMessageId: 100 }));
    const payload = x.enqueue.mock.calls.find((c) => (c[0] as any).type === 'gb_claim')![0] as any;
    expect(payload.payload.mode).toBeUndefined();
    expect(payload.payload.text).toBe('hello guest');
  });

  it('/release <note> on a card enqueues a first release (no hint)', async () => {
    await handleTelegramReply(x.d, reply('/release this is Rafael\'s guest', { replyToMessageId: 100 }));
    const payload = x.enqueue.mock.calls.find((c) => (c[0] as any).type === 'gb_release')![0] as any;
    expect(payload.payload).toMatchObject({ conversationId: 'conv-1', note: "this is Rafael's guest" });
    expect(payload.payload.guestEmail).toBeUndefined();
    expect(payload.payload.unknown).toBeUndefined();
  });

  it('/release with no note asks for one and enqueues nothing', async () => {
    await handleTelegramReply(x.d, reply('/release', { replyToMessageId: 100 }));
    expect(x.enqueue.mock.calls.some((c) => (c[0] as any).type === 'gb_release')).toBe(false);
    expect(x.send.mock.calls[0]![1]).toMatch(/add a note/i);
  });

  it('answering a pending_release with an email enqueues a release carrying guest_email', async () => {
    const d = makeDeps({
      relaysRepo: {
        findByTelegramMessage: vi.fn(async () => ({ conversationId: 'conv-1', kind: 'pending_release', draftText: JSON.stringify({ note: 'n', agents: [{ agentEmail: 'rafael@hw.test', name: 'Rafael' }] }) })),
        insertPendingConfirm: vi.fn(),
      },
    });
    await handleTelegramReply(d.d, reply('maya@example.org', { replyToMessageId: 900 }));
    const payload = d.enqueue.mock.calls.find((c) => (c[0] as any).type === 'gb_release')![0] as any;
    expect(payload.payload).toMatchObject({ conversationId: 'conv-1', note: 'n', guestEmail: 'maya@example.org' });
  });

  it('answering a pending_release with a number picks that colleague (to_agent_email)', async () => {
    const d = makeDeps({
      relaysRepo: {
        findByTelegramMessage: vi.fn(async () => ({ conversationId: 'conv-1', kind: 'pending_release', draftText: JSON.stringify({ note: 'n', agents: [{ agentEmail: 'rafael@hw.test', name: 'Rafael' }] }) })),
        insertPendingConfirm: vi.fn(),
      },
    });
    await handleTelegramReply(d.d, reply('1', { replyToMessageId: 900 }));
    const payload = d.enqueue.mock.calls.find((c) => (c[0] as any).type === 'gb_release')![0] as any;
    expect(payload.payload).toMatchObject({ toAgentEmail: 'rafael@hw.test' });
  });

  it('answering a pending_release with "unknown" sends it back to the pool', async () => {
    const d = makeDeps({
      relaysRepo: {
        findByTelegramMessage: vi.fn(async () => ({ conversationId: 'conv-1', kind: 'pending_release', draftText: JSON.stringify({ note: 'n', agents: [] }) })),
        insertPendingConfirm: vi.fn(),
      },
    });
    await handleTelegramReply(d.d, reply('unknown', { replyToMessageId: 900 }));
    const payload = d.enqueue.mock.calls.find((c) => (c[0] as any).type === 'gb_release')![0] as any;
    expect(payload.payload.unknown).toBe(true);
  });

  it('an unparseable release answer re-prompts and enqueues nothing', async () => {
    const d = makeDeps({
      relaysRepo: {
        findByTelegramMessage: vi.fn(async () => ({ conversationId: 'conv-1', kind: 'pending_release', draftText: JSON.stringify({ note: 'n', agents: [] }) })),
        insertPendingConfirm: vi.fn(),
      },
    });
    await handleTelegramReply(d.d, reply('err what', { replyToMessageId: 900 }));
    expect(d.enqueue.mock.calls.some((c) => (c[0] as any).type === 'gb_release')).toBe(false);
    expect(d.send.mock.calls[0]![1]).toMatch(/email, a number|unknown/i);
  });

  it('/unassigned is admin-only: a non-admin is refused', async () => {
    const d = makeDeps({ agents: { findByChatId: vi.fn(async () => ({ active: true, isAdmin: false, agentEmail: 'sue@hw.test' })) } });
    await handleTelegramReply(d.d, reply('/unassigned'));
    expect(d.listConversations).not.toHaveBeenCalled();
    expect(d.send.mock.calls[0]![1]).toMatch(/admins only/i);
  });

  it('/unassigned as an admin lists the unassigned guests', async () => {
    const d = makeDeps({ agents: { findByChatId: vi.fn(async () => ({ active: true, isAdmin: true, agentEmail: 'boss@hw.test' })) } });
    d.listConversations.mockResolvedValue([{ conversationId: 'c1', guestFirstName: 'Ravi' }]);
    await handleTelegramReply(d.d, reply('/unassigned'));
    expect(d.listConversations).toHaveBeenCalledWith({ unassigned: true });
    expect(d.send.mock.calls[0]![1]).toMatch(/Ravi/);
  });

  it('/awaiting as an admin lists the awaiting guests with owners', async () => {
    const d = makeDeps({ agents: { findByChatId: vi.fn(async () => ({ active: true, isAdmin: true, agentEmail: 'boss@hw.test' })) } });
    d.listConversations.mockResolvedValue([{ conversationId: 'c1', guestFirstName: 'Ravi', owner: { name: 'Sue', email: 'sue@hw.test' }, awaitingReply: true }]);
    await handleTelegramReply(d.d, reply('/awaiting'));
    expect(d.listConversations).toHaveBeenCalledWith({ awaiting: true });
    expect(d.send.mock.calls[0]![1]).toMatch(/Sue/);
  });
});
