import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { setup, inbound, CHAT } from './helpers.js';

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

const start = () =>
  s.outbox.enqueue({
    type: 'process_inbound_whatsapp',
    payload: { inboundEventId: 'e', message: inbound() },
  });

describe('gb chain', () => {
  it('identify enqueues record + enrich; record sets gb_message_id; enrich edits the card', async () => {
    s.gb.identifyGuest = async () => ({
      gbPersonId: 'p1',
      gbConversationId: 'c1',
      gbLeadId: 'l1',
      owner: { name: 'Dana', email: 'dana@example.test' },
      leadOwner: 'Dana',
      trip: 'Everest',
      guestFirstName: 'Sam',
    });
    await start();
    await s.drain(6);
    const types = (await s.q('select type from outbox')).map((r) => r.type);
    expect(types).toEqual(expect.arrayContaining(['gb_record_inbound', 'telegram_enrich']));
    expect((await s.q('select gb_message_id from messages'))[0]!.gb_message_id).toMatch(/^gb-msg-/);
    const conv = (await s.q('select * from conversations'))[0]!;
    expect(conv.gb_person_id).toBe('p1');
    expect(conv.latest_gb_lead_id).toBe('l1');
    expect(s.telegram.edits).toHaveLength(1);
    expect(s.telegram.edits[0]!.text).toContain('Sam — Everest');
    expect(s.telegram.edits[0]!.text).toContain('Dana');
    expect(s.telegram.edits[0]!.chatId).toBe(CHAT);
  });
});

describe('enrichment is non-blocking', () => {
  it('failed edit leaves relay + mapping intact and retries on its own track', async () => {
    s.telegram.failEdit = true;
    await start();
    await s.drain(3);
    const before = await s.q('select * from telegram_relays');
    expect(before).toHaveLength(1);
    expect(s.telegram.sends).toHaveLength(1);
    const enrich = (await s.q("select state, attempts from outbox where type = 'telegram_enrich'"))[0]!;
    expect(enrich.state).toBe('pending');
    expect(Number(enrich.attempts)).toBeGreaterThanOrEqual(1);
    expect((await s.q("select state from outbox where type = 'relay_to_telegram'"))[0]!.state).toBe('succeeded');
    expect((await s.q("select state from outbox where type = 'gb_record_inbound'"))[0]!.state).toBe('succeeded');
    expect(await s.q('select * from telegram_relays')).toEqual(before);
    // recovers once Telegram works again; mapping still unchanged
    s.telegram.failEdit = false;
    await s.drain(2);
    expect(s.telegram.edits).toHaveLength(1);
    expect(await s.q('select * from telegram_relays')).toEqual(before);
  });
});
