import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { sql } from 'drizzle-orm';
import { setup, inbound, CHAT } from './helpers.js';

const SECOND = '9103421297'; // additional receive-only recipient

let s: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => {
  s = await setup({ relayChatIds: [CHAT, SECOND] });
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

describe('relay fan-out to multiple recipients', () => {
  it('sends one copy to every recipient and writes one mapping row per chat', async () => {
    await enqueue();
    await s.drain(3);

    // one message per recipient, identical card
    expect(s.telegram.sends).toHaveLength(2);
    const chats = s.telegram.sends.map((x) => String(x.chatId)).sort();
    expect(chats).toEqual([SECOND, CHAT].sort());
    expect(s.telegram.sends[0]!.text).toBe(s.telegram.sends[1]!.text);

    // one mapping row per recipient, same source message, distinct chat ids
    const relays = await s.q("select telegram_chat_id, source_message_id from telegram_relays where kind = 'relay'");
    expect(relays).toHaveLength(2);
    expect(new Set(relays.map((r) => r.telegram_chat_id))).toEqual(new Set([CHAT, SECOND]));
    expect(new Set(relays.map((r) => r.source_message_id)).size).toBe(1);
  });

  it('logs each delivered card to the GB relay transcript (to_agent/card), idempotently', async () => {
    s.gb.relayLog.length = 0; // fake GB persists across the file; measure only this message
    await enqueue();
    await s.drain(5);
    const cardLogs = s.gb.relayLog.filter((r) => r.direction === 'to_agent' && r.kind === 'card');
    expect(cardLogs).toHaveLength(2); // one per recipient
    expect(new Set(cardLogs.map((r) => r.chatId))).toEqual(new Set([CHAT, SECOND]));
    // a replay of the relay job must not double-log (enqueue idempotency key on chat+telegram message id)
    await s.h.db.execute(sql`update outbox set state = 'pending' where type = 'relay_to_telegram'`);
    await s.drain(5);
    expect(s.gb.relayLog.filter((r) => r.direction === 'to_agent' && r.kind === 'card')).toHaveLength(2);
  });

  // Regression (live 2026-12-23): the transcript line carried our internal conversations.id and GB
  // rejected it (400 "conversation_id must be the one identify returned").
  it('logs cards with the GB conversation id identify returned, never the internal id', async () => {
    s.gb.relayLog.length = 0;
    await enqueue();
    await s.drain(5);
    const [convo] = await s.q('select id, gb_conversation_id from conversations');
    expect(convo!.gb_conversation_id).toBeTruthy();
    const cardLogs = s.gb.relayLog.filter((r) => r.direction === 'to_agent' && r.kind === 'card');
    expect(cardLogs.length).toBeGreaterThan(0);
    for (const r of cardLogs) {
      expect(r.conversationId).toBe(convo!.gb_conversation_id);
      expect(r.conversationId).not.toBe(convo!.id);
    }
  });

  it("enriches every recipient's card", async () => {
    await enqueue();
    await s.drain(5);
    const editedChats = new Set(s.telegram.edits.map((e) => String(e.chatId)));
    expect(editedChats).toEqual(new Set([CHAT, SECOND]));
  });

  it('deduplicates duplicate recipient ids', async () => {
    const dup = await setup({ relayChatIds: [CHAT, CHAT, SECOND, SECOND] });
    try {
      await dup.outbox.enqueue({
        type: 'process_inbound_whatsapp',
        payload: { inboundEventId: 'e1', message: inbound() },
        idempotencyKey: 'msg:wamid.dup',
      });
      await dup.drain(3);
      expect(dup.telegram.sends).toHaveLength(2); // not 4
      expect(await dup.q("select * from telegram_relays where kind = 'relay'")).toHaveLength(2);
    } finally {
      await dup.h.close();
    }
  });

  it('is idempotent per recipient: a relay job retry does not re-send to anyone', async () => {
    await enqueue();
    await s.drain(3);
    expect(s.telegram.sends).toHaveLength(2);
    // simulate redelivery of the relay job (e.g. worker died before markSucceeded)
    await s.h.db.execute(sql`update outbox set state = 'pending' where type = 'relay_to_telegram'`);
    await s.drain(3);
    expect(s.telegram.sends).toHaveLength(2); // still 2 — no re-send
    expect(await s.q("select * from telegram_relays where kind = 'relay'")).toHaveLength(2);
  });
});
