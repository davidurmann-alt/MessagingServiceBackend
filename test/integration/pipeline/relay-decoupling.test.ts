import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { sql } from 'drizzle-orm';
import { setup, inbound, CHAT } from './helpers.js';
import { AgentsRepo } from '../../../src/db/agents.repo.js';
import type { IdentifyRequest } from '../../../src/guidedboost/client.js';

const OWNER_EMAIL = 'owner@hw.test';
const OWNER_CHAT = '70007'; // the guest's real owner — distinct from the admin fallback (CHAT)

let s: Awaited<ReturnType<typeof setup>>;
let gbUp = true;
let realIdentify: (r: IdentifyRequest) => ReturnType<typeof s.gb.identifyGuest>;
beforeAll(async () => {
  s = await setup(); // admin fallback = [CHAT]
  realIdentify = s.gb.identifyGuest.bind(s.gb);
  // GB that can be taken down/up per test (transient failure => identify job retries, stays pending).
  // Guests whose text carries OWNED are owned by OWNER_EMAIL in GB (keyed off the request itself, so
  // it can't drift from the fake's creation-order conversation numbering).
  s.gb.identifyGuest = async (r: IdentifyRequest) => {
    if (!gbUp) throw new Error('GB down');
    const first = await realIdentify(r);
    if (!r.text?.includes('OWNED') || first.owner) return first;
    s.gb.setOwner(first.gbConversationId, { name: 'Owner', email: OWNER_EMAIL });
    return realIdentify(r); // same person/conversation, now with its owner + routing
  };
});
beforeEach(async () => {
  await s.reset();
  gbUp = true;
  await new AgentsRepo(s.h.db).upsertFromGb({ agentEmail: OWNER_EMAIL, telegramChatId: OWNER_CHAT, brands: ['HW'], active: true });
});
afterAll(async () => {
  await s.h.close();
});

let n = 0;
/** A brand-new guest (fresh phone => fresh GB conversation) whose GB owner is OWNER_EMAIL. */
async function newGuest() {
  n += 1;
  const phone = `+1 555 77${String(n).padStart(2, '0')}`;
  await s.outbox.enqueue({
    type: 'process_inbound_whatsapp',
    payload: { inboundEventId: `e${n}`, message: inbound({ from: phone, providerMessageId: `wamid.r${n}`, text: `hi OWNED ${n}` }) },
    idempotencyKey: `msg:wamid.r${n}`,
  });
}
const relayJob = async () => (await s.q("select state, attempts from outbox where type = 'relay_to_telegram'"))[0]!;
const identifyJob = async () => (await s.q("select state from outbox where type = 'gb_identify'"))[0]!;
const sendsTo = (chat: string) => s.telegram.sends.filter((m) => String(m.chatId) === chat);

describe('R1: time-based identify wait before the admin fallback', () => {
  it('identify answering after ~10s: the card reaches the OWNER, never the admin chats', async () => {
    await newGuest();
    gbUp = false; // GB slow/backlogged: identify not answering yet
    await s.drain(3);
    s.clock.advance(10_000); // ~10s later — still inside the 30s window
    await s.drain(2);
    expect(s.telegram.sends).toHaveLength(0); // waiting, not falling back
    gbUp = true; // identify answers
    await s.drain(3);
    expect(sendsTo(OWNER_CHAT)).toHaveLength(1);
    expect(sendsTo(CHAT)).toHaveLength(0);
  });

  it('a real outage beyond the window reaches the admin fallback — and only then', async () => {
    await newGuest();
    gbUp = false;
    await s.drain(4);
    expect(s.telegram.sends).toHaveLength(0); // inside the window: no premature fallback
    s.clock.advance(31_000); // window elapsed, identify still failing
    await s.drain(2);
    expect(sendsTo(CHAT)).toHaveLength(1); // the admin fallback, not a broadcast
    expect((await relayJob()).state).toBe('succeeded');
    // It was the TIME window that triggered: identify is still pending/retrying, not dead.
    expect(['pending', 'in_progress']).toContain((await identifyJob()).state);
    expect(await s.q("select 1 from outbox where type = 'telegram_enrich'")).toHaveLength(0);
  });

  it('waiting reschedules without consuming retry attempts', async () => {
    await newGuest();
    gbUp = false;
    await s.drain(6); // six deferrals
    const r = await relayJob();
    expect(r.state).toBe('pending');
    expect(r.attempts).toBe(0); // the old attempt-based wait would be at its limit by now
  });

  it('identify completing after a fallback never duplicates a card, even if the relay job is re-run', async () => {
    await newGuest();
    gbUp = false;
    await s.drain(2);
    s.clock.advance(31_000);
    await s.drain(2); // fallback to admin
    expect(sendsTo(CHAT)).toHaveLength(1);
    gbUp = true;
    await s.drain(3); // identify now succeeds (routing -> owner)
    // A reclaim/replay of the already-completed relay job:
    await s.h.db.execute(sql`update outbox set state = 'pending' where type = 'relay_to_telegram'`);
    await s.drain(2);
    expect(sendsTo(CHAT)).toHaveLength(1); // never re-sent to a chat that already has it
    for (const chat of new Set(s.telegram.sends.map((m) => String(m.chatId)))) {
      expect(sendsTo(chat)).toHaveLength(1); // no recipient ever gets the card twice
    }
  });

  it('identify that has already given up (dead-lettered) falls back immediately — no pointless wait', async () => {
    await newGuest();
    gbUp = false;
    await s.drain(1); // process inbound
    await s.h.db.execute(sql`update outbox set state = 'dead' where type = 'gb_identify'`);
    await s.drain(1); // no clock advance at all
    expect(sendsTo(CHAT)).toHaveLength(1);
  });

  it('a known guest (owner already recorded) is still routed immediately, even with GB down', async () => {
    await newGuest();
    await s.drain(4); // first message identified: owner recorded locally
    expect(sendsTo(OWNER_CHAT)).toHaveLength(1);
    gbUp = false;
    await s.outbox.enqueue({
      type: 'process_inbound_whatsapp',
      payload: { inboundEventId: 'second', message: inbound({ from: `+1 555 77${String(n).padStart(2, '0')}`, providerMessageId: 'wamid.second', text: 'second OWNED' }) },
      idempotencyKey: 'msg:wamid.second',
    });
    await s.drain(3);
    expect(sendsTo(OWNER_CHAT)).toHaveLength(2); // no waiting, no fallback
    expect(sendsTo(CHAT)).toHaveLength(0);
  });
});
