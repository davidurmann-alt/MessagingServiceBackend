import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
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

describe('relay under a Guided Boost outage (identify-first, admin fallback)', () => {
  it('never broadcasts: when identify fails, the card falls back to the admin chat after the retry window', async () => {
    s.gb.identifyGuest = async () => {
      throw new Error('GB down');
    };
    await s.outbox.enqueue({
      type: 'process_inbound_whatsapp',
      payload: { inboundEventId: 'e', message: inbound() },
    });
    // The relay WAITS for identify-resolved routing, then (identify still failing) uses the admin fallback.
    await s.drain(8);
    expect(s.telegram.sends).toHaveLength(1);
    expect(String(s.telegram.sends[0]!.chatId)).toBe('-1001'); // the admin fallback chat, not a broadcast
    expect(await s.q('select * from telegram_relays')).toHaveLength(1);
    const relay = (await s.q("select state from outbox where type = 'relay_to_telegram'"))[0]!;
    expect(relay.state).toBe('succeeded');
    const ident = (await s.q("select state from outbox where type = 'gb_identify'"))[0]!;
    expect(ident.state).not.toBe('succeeded'); // identify keeps retrying; recording/routing resume on recovery
    expect(await s.q("select 1 from outbox where type = 'telegram_enrich'")).toHaveLength(0);
  });
});
