import { describe, it, expect } from 'vitest';
import { FakeGuidedBoostClient } from '../../../src/guidedboost/fake-client.js';

const inbound = (idempotencyKey?: string) => ({
  conversationId: 'c1', providerMessageId: 'p1', status: 'received', idempotencyKey,
});

describe('FakeGuidedBoostClient', () => {
  it('identify is stable per normalized (brand, phone)', async () => {
    const c = new FakeGuidedBoostClient();
    const a = await c.identifyGuest({ brand: 'Brand', phone: '+1 (555) 123', text: 'hi' });
    const b = await c.identifyGuest({ brand: ' brand ', phone: '1555123', text: 'yo' });
    expect(b).toEqual(a);
    const d = await c.identifyGuest({ brand: 'Brand', phone: '999', text: 'hi' });
    const e = await c.identifyGuest({ brand: 'Other', phone: '1555123', text: 'hi' });
    expect(d.gbPersonId).not.toBe(a.gbPersonId);
    expect(e.gbPersonId).not.toBe(a.gbPersonId);
    expect(d.gbConversationId).not.toBe(a.gbConversationId);
  });

  it('same idempotencyKey returns same result and one record', async () => {
    const c = new FakeGuidedBoostClient();
    const r1 = await c.recordInboundMessage(inbound('k1'));
    const r2 = await c.recordInboundMessage(inbound('k1'));
    expect(r2.gbMessageId).toBe(r1.gbMessageId);
    expect(r1.created).toBe(true);
    expect(r2.created).toBe(false); // idempotent replay is not a new insert
    expect(c.records).toHaveLength(1);
  });

  it('different keys or no key yield distinct ids', async () => {
    const c = new FakeGuidedBoostClient();
    const ids = [
      (await c.recordInboundMessage(inbound('a'))).gbMessageId,
      (await c.recordInboundMessage(inbound('b'))).gbMessageId,
      (await c.recordInboundMessage(inbound())).gbMessageId,
      (await c.recordOutboundMessage({ conversationId: 'c1', providerMessageId: 'o1', text: 't', status: 'sent' })).gbMessageId,
    ];
    expect(new Set(ids).size).toBe(4);
    expect(ids[0]).toBe('gb-msg-1');
    expect(c.records).toHaveLength(4);
  });

  it('records status updates', async () => {
    const c = new FakeGuidedBoostClient();
    await expect(c.updateMessageStatus({ providerMessageId: 'p', status: 'delivered' })).resolves.toBeUndefined();
    expect(c.statusUpdates).toHaveLength(1);
  });

  it('returns phase-1 agent settings', async () => {
    const c = new FakeGuidedBoostClient();
    const s = await c.getAgentMessagingSettings({ brand: 'B' });
    expect(s).toHaveProperty('telegramChatId', undefined);
  });
});
