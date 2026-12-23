import { describe, it, expect, vi } from 'vitest';
import { makeGbRelayLog, type GbRelayLogPayload } from '../../../src/outbox/handlers/gb-relay-log.js';
import type { OutboxJob } from '../../../src/outbox/repo.js';

const job = (payload: GbRelayLogPayload): OutboxJob => ({ payload } as unknown as OutboxJob);

type ConvoRow = { gbConversationId: string | null; latestGbLeadId: string | null };
const convos = (rows: Record<string, ConvoRow>) => ({
  getById: vi.fn(async (id: string) => rows[id] as never),
});

const GB_CONV = 'adf89801-8c6a-48c6-8d33-988df3cf60a1:HW';
const GB_LEAD = '22222222-2222-4222-8222-222222222222';

describe('makeGbRelayLog', () => {
  it('forwards a to_agent card line, sending the GB conversation id identify returned (not our internal id)', async () => {
    const recordRelayMessage = vi.fn(async () => ({ recorded: true }));
    const h = makeGbRelayLog({ gb: { recordRelayMessage }, conversations: convos({ c1: { gbConversationId: GB_CONV, latestGbLeadId: GB_LEAD } }) });
    await h(job({ chatId: '555', direction: 'to_agent', kind: 'card', providerMessageId: '41', conversationId: 'c1', leadId: 'l1' }));
    expect(recordRelayMessage).toHaveBeenCalledWith({
      chatId: '555', direction: 'to_agent', kind: 'card', providerMessageId: '41', conversationId: GB_CONV, leadId: 'l1',
    });
  });

  // Regression (live 2026-12-23): GB answered 400 "conversation_id must be the one identify returned"
  // because the payload's internal conversations.id was sent verbatim. Jobs already queued with the
  // internal id (and their retries) must be mapped at run time.
  it('never sends the internal conversation id, even for a job enqueued before the fix', async () => {
    const recordRelayMessage = vi.fn(async () => ({ recorded: true }));
    const internal = '4a65f1f2-7469-448c-a833-abc5e0bf4f4b';
    await makeGbRelayLog({ gb: { recordRelayMessage }, conversations: convos({ [internal]: { gbConversationId: GB_CONV, latestGbLeadId: null } }) })(
      job({ chatId: '6506979868', direction: 'to_agent', kind: 'card', providerMessageId: '41', conversationId: internal }),
    );
    const sent = (recordRelayMessage.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(sent.conversationId).toBe(GB_CONV);
    expect(JSON.stringify(sent)).not.toContain(internal);
  });

  it('omits conversation_id while the conversation is not identified yet (admin-fallback card)', async () => {
    const recordRelayMessage = vi.fn(async () => ({ recorded: true }));
    await makeGbRelayLog({ gb: { recordRelayMessage }, conversations: convos({ c1: { gbConversationId: null, latestGbLeadId: null } }) })(
      job({ chatId: '555', direction: 'to_agent', kind: 'card', providerMessageId: '41', conversationId: 'c1' }),
    );
    const sent = (recordRelayMessage.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(sent).not.toHaveProperty('conversationId');
    expect(sent).not.toHaveProperty('leadId');
  });

  it('picks up the GB id on a retry once identify has landed', async () => {
    const recordRelayMessage = vi.fn(async () => ({ recorded: true }));
    const row: ConvoRow = { gbConversationId: null, latestGbLeadId: null };
    const h = makeGbRelayLog({ gb: { recordRelayMessage }, conversations: convos({ c1: row }) });
    const j = job({ chatId: '555', direction: 'to_agent', kind: 'card', providerMessageId: '41', conversationId: 'c1' });
    await h(j);
    row.gbConversationId = GB_CONV;
    row.latestGbLeadId = GB_LEAD;
    await h(j);
    expect((recordRelayMessage.mock.calls[1] as unknown as [Record<string, unknown>])[0]).toMatchObject({ conversationId: GB_CONV, leadId: GB_LEAD });
  });

  it('omits conversation_id when the conversation row is missing', async () => {
    const recordRelayMessage = vi.fn(async () => ({ recorded: true }));
    await makeGbRelayLog({ gb: { recordRelayMessage }, conversations: convos({}) })(
      job({ chatId: '555', direction: 'to_agent', providerMessageId: '41', conversationId: 'gone' }),
    );
    expect((recordRelayMessage.mock.calls[0] as unknown as [Record<string, unknown>])[0]).not.toHaveProperty('conversationId');
  });

  it('forwards a from_agent reply with text and fills lead_id from the conversation', async () => {
    const recordRelayMessage = vi.fn(async () => ({ recorded: true }));
    await makeGbRelayLog({ gb: { recordRelayMessage }, conversations: convos({ c2: { gbConversationId: GB_CONV, latestGbLeadId: GB_LEAD } }) })(
      job({ chatId: '9', direction: 'from_agent', kind: 'reply', providerMessageId: '7', text: 'hello', conversationId: 'c2' }),
    );
    expect(recordRelayMessage).toHaveBeenCalledWith(
      expect.objectContaining({ direction: 'from_agent', kind: 'reply', text: 'hello', conversationId: GB_CONV, leadId: GB_LEAD }),
    );
  });

  it('does not look up a conversation when the line is about none', async () => {
    const recordRelayMessage = vi.fn(async () => ({ recorded: true }));
    const c = convos({});
    await makeGbRelayLog({ gb: { recordRelayMessage }, conversations: c })(
      job({ chatId: '1', direction: 'to_agent', kind: 'alert', providerMessageId: '2' }),
    );
    expect(c.getById).not.toHaveBeenCalled();
  });

  it('propagates a GB failure so the outbox retries (never silently drops)', async () => {
    const recordRelayMessage = vi.fn(async () => { throw new Error('503'); });
    await expect(makeGbRelayLog({ gb: { recordRelayMessage }, conversations: convos({}) })(
      job({ chatId: '1', direction: 'to_agent', providerMessageId: '2' }),
    )).rejects.toThrow('503');
  });
});
