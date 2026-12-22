import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { describeMedia } from '../../../src/domain/media.js';
import { setup, inbound } from './helpers.js';

let s: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => {
  s = await setup();
});
beforeEach(async () => {
  await s.reset();
});
afterAll(async () => {
  await s.h.close();
});

const enqueue = (m = inbound()) =>
  s.outbox.enqueue({
    type: 'process_inbound_whatsapp',
    payload: { inboundEventId: 'e1', message: m },
    idempotencyKey: `msg:${m.providerMessageId}`,
  });

describe('process_inbound_whatsapp', () => {
  it('measures the 24h window from message.timestamp, falling back to now when invalid', async () => {
    const handler = s.registry.get('process_inbound_whatsapp')!;
    const iso = '2024-01-02T03:04:05.000Z';
    await handler({ payload: { inboundEventId: 'e1', message: inbound({ timestamp: iso }) } } as never);
    const r1 = await s.q('select last_inbound_at from conversations');
    expect(new Date(r1[0]!.last_inbound_at as string).toISOString()).toBe(iso);
    await handler({ payload: { inboundEventId: 'e2', message: inbound({ providerMessageId: 'wamid.2', timestamp: 'garbage' }) } } as never);
    const r2 = await s.q('select last_inbound_at from conversations');
    expect(Date.now() - new Date(r2[0]!.last_inbound_at as string).getTime()).toBeLessThan(60_000);
  });

  it('upserts one conversation, one message, enqueues relay + identify', async () => {
    await enqueue();
    await s.worker.runOnce(new Date(Date.now() + 3_600_000));
    expect(await s.q('select * from conversations')).toHaveLength(1);
    const msgs = await s.q('select * from messages');
    expect(msgs).toHaveLength(1);
    expect(msgs[0]!.status).toBe('received');
    const types = (await s.q('select type from outbox')).map((r) => r.type);
    expect(types).toContain('relay_to_telegram');
    expect(types).toContain('gb_identify');
  });

  it('is idempotent when the same job reruns', async () => {
    const handler = s.registry.get('process_inbound_whatsapp')!;
    const job = { payload: { inboundEventId: 'e1', message: inbound() } } as never;
    await handler(job);
    await handler(job);
    expect(await s.q('select * from conversations')).toHaveLength(1);
    expect(await s.q('select * from messages')).toHaveLength(1);
    expect(await s.q("select * from outbox where type = 'relay_to_telegram'")).toHaveLength(1);
  });

  it('relays a full card with pending/unassigned placeholders', async () => {
    await enqueue();
    // Identify-first routing: the relay waits for identify to resolve routing, then uses the admin
    // fallback for this unassigned guest. Drain enough rounds to cover process -> identify -> relay.
    await s.drain(6);
    expect(s.telegram.sends).toHaveLength(1);
    const card = s.telegram.sends[0]!.text;
    expect(card).toContain('Guest — pending');
    expect(card).toContain('15550100');
    expect(card).toContain('unassigned');
    expect(card).toContain('Hello there');
    expect(card).toMatch(/#conv:[0-9a-f-]{36}/);
  });

  it('relays media-only messages via describeMedia and records them', async () => {
    const media = { type: 'image', id: 'm1' };
    await enqueue(inbound({ text: undefined, media }));
    await s.drain(6);
    expect(s.telegram.sends[0]!.text).toContain(describeMedia(media));
    const msgs = await s.q('select * from messages');
    expect(msgs).toHaveLength(1);
    expect(msgs[0]!.media).toEqual(media);
  });
});
