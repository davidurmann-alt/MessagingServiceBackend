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
const AGENT = 555; // David (primary agent)
const NISHKA = 9103421297; // listed in TELEGRAM_REPLY_CHAT_IDS (legacy: no longer authorizes)
const OTHER = 999; // never authorized

let h: DbHandle;
let sent: { chatId: number | string; text: string }[];
let nextMsgId: number;

/** App whose reply allowlist = the given set. */
function makeApp(replyChatIds: string[]): FastifyInstance {
  const provider = new TelegramProvider({ botToken: 'bt', webhookSecret: SECRET });
  provider.send = async (chatId, text) => {
    sent.push({ chatId, text });
    return { messageId: nextMsgId++ };
  };
  return buildApp({
    logger: pino({ level: 'silent' }),
    db: h.db,
    outboxRepo: new OutboxRepo(h.db),
    telegramProvider: provider,
    conversationsRepo: new ConversationsRepo(h.db),
    telegramRelaysRepo: new TelegramRelaysRepo(h.db),
    agentChatId: String(AGENT),
    replyChatIds,
  });
}

let enabledApp: FastifyInstance; // David + Nishka
let defaultApp: FastifyInstance; // David only (TELEGRAM_REPLY_CHAT_IDS unset)

beforeAll(async () => {
  h = await getDb({ DATABASE_URL: 'memory://' });
  await runMigrations(h);
  enabledApp = makeApp([String(AGENT), String(NISHKA)]);
  defaultApp = makeApp([String(AGENT)]);
  await enabledApp.ready();
  await defaultApp.ready();
});
afterAll(async () => {
  await enabledApp.close();
  await defaultApp.close();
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
// A reply now enqueues the claim gate (gb_claim), which forwards to wa_send_outbound after a won claim.
const waJobs = async () => (await rows('outbox')).filter((r) => r.type === 'gb_claim');
const post = (app: FastifyInstance, message: Record<string, unknown>, chatId: number, updateId = 1) =>
  app.inject({
    method: 'POST',
    url: '/webhooks/telegram',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': SECRET },
    payload: JSON.stringify({ update_id: updateId, message: { chat: { id: chatId }, date: 1, ...message } }),
  });
const seedConv = async (phone: string) => {
  const r = await h.db.execute(
    sql`insert into conversations (brand, wa_phone, person_key, last_inbound_at) values ('b', ${phone}, ${'b:' + phone}, ${'2026-01-01T00:00:00Z'}) returning id`,
  );
  return (r as unknown as { rows: { id: string }[] }).rows[0]!.id;
};
const seedRelay = async (chatId: number, msgId: number, convId: string) =>
  h.db.execute(
    sql`insert into telegram_relays (telegram_chat_id, telegram_message_id, conversation_id, kind) values (${String(chatId)}, ${String(msgId)}, ${convId}, ${'relay'})`,
  );

// messaging.md: the agent registry decides who may reply; the environment only vouches for the primary
// admin chat. TELEGRAM_REPLY_CHAT_IDS no longer authorizes (those agents link via sign-up instead).
describe('reply authorization: primary admin chat + registry (TELEGRAM_REPLY_CHAT_IDS is legacy)', () => {
  it('David (primary agent) can still reply — enqueues outbound tagged with his chat', async () => {
    const c = await seedConv('15550001');
    await seedRelay(AGENT, 100, c);
    const r = await post(enabledApp, { message_id: 2, text: 'hi guest', reply_to_message: { message_id: 100, chat: { id: AGENT } } }, AGENT);
    expect(r.statusCode).toBe(200);
    const j = await waJobs();
    expect(j).toHaveLength(1);
    expect(j[0].payload).toMatchObject({ conversationId: c, text: 'hi guest', replyChatId: String(AGENT) });
  });

  it('a chat listed only in TELEGRAM_REPLY_CHAT_IDS can NOT reply (must be a registered agent)', async () => {
    const c = await seedConv('15550001');
    await seedRelay(NISHKA, 200, c); // she replies to her own relayed card
    const r = await post(enabledApp, { message_id: 3, text: 'from nishka', reply_to_message: { message_id: 200, chat: { id: NISHKA } } }, NISHKA);
    expect(r.statusCode).toBe(200);
    expect(await waJobs()).toHaveLength(0);
    expect(sent).toHaveLength(0); // no sign-up deps (no GB) in this app: silently ignored
  });

  it('Nishka CANNOT reply when TELEGRAM_REPLY_CHAT_IDS is unset (default app)', async () => {
    const c = await seedConv('15550001');
    await seedRelay(NISHKA, 200, c);
    const r = await post(defaultApp, { message_id: 4, text: 'from nishka', reply_to_message: { message_id: 200, chat: { id: NISHKA } } }, NISHKA);
    expect(r.statusCode).toBe(200);
    expect(await waJobs()).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it('an unrelated chat is rejected even when reply auth is enabled', async () => {
    const c = await seedConv('15550001');
    await seedRelay(OTHER, 300, c);
    const r = await post(enabledApp, { message_id: 5, text: 'evil', reply_to_message: { message_id: 300, chat: { id: OTHER } } }, OTHER);
    expect(r.statusCode).toBe(200);
    expect(await waJobs()).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it('an authorized chat still cannot trigger a send with an arbitrary (non reply-to) message', async () => {
    await seedConv('15550001');
    const r = await post(enabledApp, { message_id: 6, text: 'just chatting' }, AGENT); // no reply_to
    expect(r.statusCode).toBe(200);
    expect(await waJobs()).toHaveLength(0); // never an immediate send
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toBe("Reply to a guest's message card to send a response.");
    expect(sent[0].text).not.toContain('15550001'); // no guest phone exposed
  });

  it('a reply-to an unknown/invalid card does not trigger a send', async () => {
    await seedConv('15550001');
    const r = await post(enabledApp, { message_id: 7, text: 'x', reply_to_message: { message_id: 42, chat: { id: AGENT } } }, AGENT);
    expect(r.statusCode).toBe(200);
    expect(await waJobs()).toHaveLength(0);
    expect(sent[0].text).toContain("Couldn't match");
  });
});
