import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { bootE2E, type E2E } from './helpers.js';
import { metaInboundText, GUEST_PHONE } from './fixtures/meta.js';

let s: E2E;
beforeAll(async () => {
  s = await bootE2E();
});
beforeEach(async () => {
  await s.reset();
});
afterAll(async () => {
  await s.close();
});

describe('Guided Boost outage (anti-goal: never block or lose guest messages)', () => {
  it('relays despite GB down, then records once GB recovers', async () => {
    const ident = s.gb.identifyGuest.bind(s.gb);
    const recIn = s.gb.recordInboundMessage.bind(s.gb);
    let down = true;
    s.gb.identifyGuest = async (r) => {
      if (down) throw new Error('GB down');
      return ident(r);
    };
    s.gb.recordInboundMessage = async (r) => {
      if (down) throw new Error('GB down');
      return recIn(r);
    };

    expect((await s.postMeta(metaInboundText('wamid.R1', 'Need help urgently'))).statusCode).toBe(200);
    // Outage phase kept short in total (each round is a failed identify attempt; identify must still
    // have retries left when GB recovers, as in a real outage shorter than its retry budget).
    await s.drain(3);
    // A brand-new guest's card first waits (time-based) for identify to name the right owner ...
    expect(s.telegram.sends).toHaveLength(0);
    // ... and once the identify window has elapsed with GB still down, it is relayed (admin fallback):
    // GB being down delays the card by at most the window; it never blocks or loses it.
    s.clock.advance(31_000);
    await s.drain(2); // (few rounds: identify keeps failing meanwhile and must not exhaust its retries)

    expect(await s.q('select * from inbound_events')).toHaveLength(1);
    expect(s.telegram.sends).toHaveLength(1);
    expect(s.telegram.sends[0]!.text).toContain(GUEST_PHONE);
    expect(s.telegram.sends[0]!.text).toContain('Need help urgently');
    const relayJob = await s.q("select state from outbox where type = 'relay_to_telegram'");
    expect(relayJob.map((j) => j.state)).toEqual(['succeeded']);
    expect((await s.q("select gb_message_id from messages where direction = 'inbound'"))[0]!.gb_message_id).toBeNull();
    expect(s.gb.records).toHaveLength(0);

    down = false;
    await s.drain(10);
    expect((await s.q("select gb_message_id from messages where direction = 'inbound'"))[0]!.gb_message_id).toMatch(
      /^gb-msg-/,
    );
    expect(s.gb.records.filter((x) => x.direction === 'inbound')).toHaveLength(1);
    expect(s.telegram.sends).toHaveLength(1); // still exactly one card
  });
});
