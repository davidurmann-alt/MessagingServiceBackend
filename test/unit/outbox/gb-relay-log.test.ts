import { describe, it, expect, vi } from 'vitest';
import { makeGbRelayLog, type GbRelayLogPayload } from '../../../src/outbox/handlers/gb-relay-log.js';
import type { OutboxJob } from '../../../src/outbox/repo.js';

const job = (payload: GbRelayLogPayload): OutboxJob => ({ payload } as unknown as OutboxJob);

describe('makeGbRelayLog', () => {
  it('forwards a to_agent card line to recordRelayMessage, omitting absent optionals', async () => {
    const recordRelayMessage = vi.fn(async () => ({ recorded: true }));
    const h = makeGbRelayLog({ gb: { recordRelayMessage } });
    await h(job({ chatId: '555', direction: 'to_agent', kind: 'card', providerMessageId: '41', conversationId: 'c1', leadId: 'l1' }));
    expect(recordRelayMessage).toHaveBeenCalledWith({
      chatId: '555', direction: 'to_agent', kind: 'card', providerMessageId: '41', conversationId: 'c1', leadId: 'l1',
    });
  });

  it('forwards a from_agent reply with text', async () => {
    const recordRelayMessage = vi.fn(async () => ({ recorded: true }));
    await makeGbRelayLog({ gb: { recordRelayMessage } })(
      job({ chatId: '9', direction: 'from_agent', kind: 'reply', providerMessageId: '7', text: 'hello', conversationId: 'c2' }),
    );
    expect(recordRelayMessage).toHaveBeenCalledWith(
      expect.objectContaining({ direction: 'from_agent', kind: 'reply', text: 'hello' }),
    );
  });

  it('propagates a GB failure so the outbox retries (never silently drops)', async () => {
    const recordRelayMessage = vi.fn(async () => { throw new Error('503'); });
    await expect(makeGbRelayLog({ gb: { recordRelayMessage } })(
      job({ chatId: '1', direction: 'to_agent', providerMessageId: '2' }),
    )).rejects.toThrow('503');
  });
});
