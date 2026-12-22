import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import pino from 'pino';
import { sql } from 'drizzle-orm';
import { getDb, type DbHandle } from '../../../src/db/client.js';
import { runMigrations } from '../../../src/db/migrate.js';
import { OutboxRepo } from '../../../src/outbox/repo.js';
import { ConversationsRepo } from '../../../src/db/conversations.repo.js';
import { TelegramRelaysRepo } from '../../../src/db/telegram-relays.repo.js';
import { TelegramProvider } from '../../../src/providers/telegram/provider.js';
import { buildApp } from '../../../src/http/app.js';

const SECRET = 'tg-secret';
const CHAT = 555;
let h: DbHandle;
let app: FastifyInstance;
let sent: { chatId: number | string; text: string }[];
let nextMsgId: number;

beforeAll(async () => {
  h = await getDb({ DATABASE_URL: 'memory://' });
  await runMigrations(h);
  const provider = new TelegramProvider({ botToken: 'bt', webhookSecret: SECRET });
  provider.send = async (chatId, text) => {
    sent.push({ chatId, text });
    return { messageId: nextMsgId++ };
  };
  app = buildApp({
    logger: pino({ level: 'silent' }),
    db: h.db,
    outboxRepo: new OutboxRepo(h.db),
    telegramProvider: provider,
    conversationsRepo: new ConversationsRepo(h.db),
    telegramRelaysRepo: new TelegramRelaysRepo(h.db),
    agentChatId: String(CHAT),
  });
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await h.close();
});
beforeEach(async () => {
  sent = [];
  nextMsgId = 9000;
  await h.db.execute(sql`delete from telegram_relays`);
  await h.db.execute(sql`delete from outbox`);
  await h.db.execute(sql`delete from conversations`);
});

const rows = async (table: string) =>
  ((await h.db.execute(sql.raw(`select * from ${table}`))) as unknown as { rows: Record<string, any>[] }).rows;
// A reply now enqueues the claim gate (gb_claim); it forwards to wa_send_outbound only after a won claim.
const jobs = async () => (await rows('outbox')).filter((r) => r.type === 'gb_claim');
const post = (message: Record<string, unknown>, secret: string = SECRET, updateId = 1, chatId = CHAT) =>
  app.inject({
    method: 'POST',
    url: '/webhooks/telegram',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': secret },
    payload: JSON.stringify({ update_id: updateId, message: { chat: { id: chatId }, date: 1, ...message } }),
  });
const seedConv = async (phone: string, at: string) => {
  const r = await h.db.execute(
    sql`insert into conversations (brand, wa_phone, person_key, last_inbound_at) values ('b', ${phone}, ${'b:' + phone}, ${at}) returning id`,
  );
  return (r as unknown as { rows: { id: string }[] }).rows[0]!.id;
};
const seedRelay = async (msgId: number, convId: string, kind: string, draft: string | null = null) =>
  h.db.execute(
    sql`insert into telegram_relays (telegram_chat_id, telegram_message_id, conversation_id, kind, draft_text) values (${String(CHAT)}, ${String(msgId)}, ${convId}, ${kind}, ${draft})`,
  );

describe('POST /webhooks/telegram', () => {
  it('bad secret -> 401, nothing enqueued', async () => {
    const r = await post({ message_id: 1, text: 'hi' }, 'wrong');
    expect(r.statusCode).toBe(401);
    expect(await jobs()).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it('reply_to a relay row enqueues outbound to that conversation', async () => {
    const c = await seedConv('15550001', '2026-01-01T00:00:00Z');
    await seedRelay(100, c, 'relay');
    const r = await post({ message_id: 2, text: 'hello guest', reply_to_message: { message_id: 100, chat: { id: CHAT } } });
    expect(r.statusCode).toBe(200);
    const j = await jobs();
    expect(j).toHaveLength(1);
    expect(j[0].payload).toMatchObject({ conversationId: c, text: 'hello guest', replyChatId: String(CHAT), telegramMessageId: '2', correlationId: expect.any(String) });
    expect(j[0].idempotency_key).toBe(`claim:tg:${CHAT}:2`);
    expect(sent).toHaveLength(0);
  });

  it('no reply_to -> instruction only: no outbound, no guest details, no pending row', async () => {
    await seedConv('15550001', '2026-01-01T00:00:00Z');
    await seedConv('15550002', '2026-02-01T00:00:00Z');
    const r = await post({ message_id: 3, text: 'ambiguous msg' });
    expect(r.statusCode).toBe(200);
    expect(await jobs()).toHaveLength(0);
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toBe("Reply to a guest's message card to send a response.");
    // No guest phone, brand or echo of the draft — nothing that identifies any conversation.
    expect(sent[0].text).not.toMatch(/15550001|15550002|\+?\d{7,}/);
    expect(sent[0].text).not.toContain('ambiguous msg');
    expect(sent[0].text).not.toMatch(/#conv:|\(b\)/);
    expect((await rows('telegram_relays')).filter((x) => x.kind === 'pending_confirm')).toHaveLength(0);
  });

  // Legacy: a confirm prompt created before this change can still be answered; the draft still goes
  // through the claim gate (it is not re-routed to a new or different guest).
  it('reply_to a pre-existing confirm prompt still sends the stored draft through the claim gate', async () => {
    const c = await seedConv('15550001', '2026-01-01T00:00:00Z');
    await seedRelay(9000, c, 'pending_confirm', 'original draft');
    const r = await post({ message_id: 4, text: 'yes', reply_to_message: { message_id: 9000, chat: { id: CHAT } } });
    expect(r.statusCode).toBe(200);
    const j = await jobs();
    expect(j).toHaveLength(1);
    expect(j[0].payload).toMatchObject({ conversationId: c, text: 'original draft', correlationId: expect.any(String) });
  });

  it('update from a non-agent chat is ignored entirely', async () => {
    const c = await seedConv('15550001', '2026-01-01T00:00:00Z');
    await seedRelay(100, c, 'relay');
    const before = (await rows('telegram_relays')).length;
    const r1 = await post({ message_id: 7, text: 'evil' }, SECRET, 1, 999);
    const r2 = await post({ message_id: 8, text: 'evil2', reply_to_message: { message_id: 100, chat: { id: 999 } } }, SECRET, 2, 999);
    expect(r1.statusCode).toBe(200);
    expect(r2.statusCode).toBe(200);
    expect(await jobs()).toHaveLength(0);
    expect(sent).toHaveLength(0);
    expect(await rows('telegram_relays')).toHaveLength(before);
  });

  it('a receive-only recipient that got a relay still cannot reply (not the authorized agent)', async () => {
    const SECOND = 9103421297; // additional relay recipient, NOT the authorized agent chat
    const c = await seedConv('15550001', '2026-01-01T00:00:00Z');
    // this recipient received its own copy of the relay card (its own chat + message id)
    await h.db.execute(
      sql`insert into telegram_relays (telegram_chat_id, telegram_message_id, conversation_id, kind) values (${String(SECOND)}, ${'200'}, ${c}, ${'relay'})`,
    );
    // it replies to its own relayed card — must be ignored by the allowlist, no WhatsApp send
    const r = await post(
      { message_id: 9, text: 'I am not David', reply_to_message: { message_id: 200, chat: { id: SECOND } } },
      SECRET,
      3,
      SECOND,
    );
    expect(r.statusCode).toBe(200);
    expect(await jobs()).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it('reply_to unknown message -> notice, nothing enqueued', async () => {
    await seedConv('15550001', '2026-01-01T00:00:00Z');
    const r = await post({ message_id: 5, text: 'x', reply_to_message: { message_id: 42, chat: { id: CHAT } } });
    expect(r.statusCode).toBe(200);
    expect(await jobs()).toHaveLength(0);
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toContain("Couldn't match");
  });

  it('ambiguous with no conversations -> the same instruction (existence of guests not revealed)', async () => {
    const r = await post({ message_id: 6, text: 'x' });
    expect(r.statusCode).toBe(200);
    expect(await jobs()).toHaveLength(0);
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toBe("Reply to a guest's message card to send a response.");
    expect(await rows('telegram_relays')).toHaveLength(0);
  });
});
