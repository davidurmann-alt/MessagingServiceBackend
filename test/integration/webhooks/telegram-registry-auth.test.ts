import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import pino from 'pino';
import { sql } from 'drizzle-orm';
import { getDb, type DbHandle } from '../../../src/db/client.js';
import { runMigrations } from '../../../src/db/migrate.js';
import { OutboxRepo } from '../../../src/outbox/repo.js';
import { ConversationsRepo } from '../../../src/db/conversations.repo.js';
import { TelegramRelaysRepo } from '../../../src/db/telegram-relays.repo.js';
import { AgentsRepo } from '../../../src/db/agents.repo.js';
import { TelegramProvider } from '../../../src/providers/telegram/provider.js';
import { FakeGuidedBoostClient } from '../../../src/guidedboost/fake-client.js';
import { buildApp } from '../../../src/http/app.js';
import { SIGNUP_PROMPT } from '../../../src/usecases/handle-agent-signup.js';

const SECRET = 'tg-secret';
const BOOT = 555;      // David — configured bootstrap chat (in replyChatIds), no registry row needed
const REG = 700700;    // a registry-only agent: active in `agents`, NOT in replyChatIds
const ADMIN = 800800;  // an admin agent in the registry
const OTHER = 999;     // never authorized

let h: DbHandle;
let agentsRepo: AgentsRepo;
let gb: FakeGuidedBoostClient;
let sent: { chatId: number | string; text: string }[];
let contactReqs: { chatId: number | string; text: string }[];
let nextMsgId: number;

/** Build an app with a given bootstrap allowlist and (optionally) a substitute agents repo. */
function makeApp(opts: { replyChatIds: string[]; agents?: AgentsRepo; failContactRequest?: boolean }): FastifyInstance {
  const provider = new TelegramProvider({ botToken: 'bt', webhookSecret: SECRET });
  provider.send = async (chatId, text) => { sent.push({ chatId, text }); return { messageId: nextMsgId++ }; };
  provider.sendContactRequest = async (chatId, text) => {
    if (opts.failContactRequest) throw new Error('telegram 502');
    contactReqs.push({ chatId, text });
    return { messageId: nextMsgId++ };
  };
  provider.sendRemovingKeyboard = async (chatId, text) => { sent.push({ chatId, text }); return { messageId: nextMsgId++ }; };
  return buildApp({
    logger: pino({ level: 'silent' }),
    db: h.db,
    outboxRepo: new OutboxRepo(h.db),
    telegramProvider: provider,
    conversationsRepo: new ConversationsRepo(h.db),
    telegramRelaysRepo: new TelegramRelaysRepo(h.db),
    agentsRepo: opts.agents ?? agentsRepo,
    gb,
    agentChatId: String(BOOT),
    replyChatIds: opts.replyChatIds,
  });
}

beforeAll(async () => {
  h = await getDb({ DATABASE_URL: 'memory://' });
  await runMigrations(h);
});
afterAll(async () => { await h.close(); });

beforeEach(async () => {
  sent = [];
  contactReqs = [];
  nextMsgId = 9000;
  await h.db.execute(sql`delete from agents`);
  await h.db.execute(sql`delete from telegram_relays`);
  await h.db.execute(sql`delete from outbox`);
  await h.db.execute(sql`delete from conversations`);
  agentsRepo = new AgentsRepo(h.db);
  gb = new FakeGuidedBoostClient();
});

const post = (app: FastifyInstance, message: Record<string, unknown>, chatId: number, updateId = 1) =>
  app.inject({
    method: 'POST',
    url: '/webhooks/telegram',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': SECRET },
    payload: JSON.stringify({ update_id: updateId, message: { chat: { id: chatId }, date: 1, ...message } }),
  });

/** A message in a one-to-one chat with the bot, as Telegram sends it (chat.type private, from.id = chat id). */
const privatePost = (app: FastifyInstance, chatId: number, message: Record<string, unknown>, updateId = 1) =>
  post(app, { chat: { id: chatId, type: 'private' }, from: { id: chatId }, ...message }, chatId, updateId);

const rows = async (table: string) =>
  ((await h.db.execute(sql.raw(`select * from ${table}`))) as unknown as { rows: Record<string, any>[] }).rows;
const claimJobs = async () => (await rows('outbox')).filter((r) => r.type === 'gb_claim');

const seedConv = async (phone: string) => {
  const r = await h.db.execute(
    sql`insert into conversations (brand, wa_phone, person_key, last_inbound_at) values ('HW', ${phone}, ${'HW:' + phone}, ${'2026-01-01T00:00:00Z'}) returning id`,
  );
  return (r as unknown as { rows: { id: string }[] }).rows[0]!.id;
};
const seedRelay = (chatId: number, msgId: number, convId: string) =>
  h.db.execute(
    sql`insert into telegram_relays (telegram_chat_id, telegram_message_id, conversation_id, kind) values (${String(chatId)}, ${String(msgId)}, ${convId}, ${'relay'})`,
  );
/** A reply from `chatId` to its own card at `cardMsgId`, for conversation `conv`. */
const replyToCard = (app: FastifyInstance, chatId: number, cardMsgId: number, conv: string, text: string, msgId: number) =>
  post(app, { message_id: msgId, text, reply_to_message: { message_id: cardMsgId, chat: { id: chatId } } }, chatId, msgId);

async function registerAgent(email: string, chatId: number, opts?: { active?: boolean; admin?: boolean }) {
  await agentsRepo.upsertFromGb({ agentEmail: email, displayName: email.split('@')[0], telegramChatId: String(chatId), brands: ['HW'], active: opts?.active ?? true });
  if (opts?.admin) await agentsRepo.setAdmins([email]);
}

describe('registry-based Telegram reply authorization', () => {
  it('a newly registered (registry-only) agent — absent from replyChatIds — can reply', async () => {
    await registerAgent('reg@hw.test', REG);
    const app = makeApp({ replyChatIds: [String(BOOT)] }); // REG is NOT in the bootstrap allowlist
    await app.ready();
    const c = await seedConv('15550001');
    await seedRelay(REG, 100, c);
    const r = await replyToCard(app, REG, 100, c, 'hi guest', 10);
    expect(r.statusCode).toBe(200);
    const j = await claimJobs();
    expect(j).toHaveLength(1);
    expect(j[0].payload).toMatchObject({ conversationId: c, text: 'hi guest', replyChatId: String(REG) });
    await app.close();
  });

  it('a configured bootstrap agent (in replyChatIds, no registry row) still replies', async () => {
    const app = makeApp({ replyChatIds: [String(BOOT)] });
    await app.ready();
    const c = await seedConv('15550002');
    await seedRelay(BOOT, 101, c);
    const r = await replyToCard(app, BOOT, 101, c, 'from david', 11);
    expect(r.statusCode).toBe(200);
    expect(await claimJobs()).toHaveLength(1);
    await app.close();
  });

  it('an unknown chat — not bootstrapped, no registry row — is rejected silently', async () => {
    const app = makeApp({ replyChatIds: [String(BOOT)] });
    await app.ready();
    const c = await seedConv('15550003');
    await seedRelay(OTHER, 102, c);
    const r = await replyToCard(app, OTHER, 102, c, 'evil', 12);
    expect(r.statusCode).toBe(200);
    expect(await claimJobs()).toHaveLength(0);
    expect(sent).toHaveLength(0);
    await app.close();
  });

  it('a DEACTIVATED registry agent is rejected (active=false does not authorize)', async () => {
    await registerAgent('gone@hw.test', REG, { active: false });
    const app = makeApp({ replyChatIds: [String(BOOT)] });
    await app.ready();
    const c = await seedConv('15550004');
    await seedRelay(REG, 103, c);
    const r = await replyToCard(app, REG, 103, c, 'still here?', 13);
    expect(r.statusCode).toBe(200);
    expect(await claimJobs()).toHaveLength(0);
    await app.close();
  });

  it('a non-admin registry agent is refused the admin views', async () => {
    await registerAgent('reg@hw.test', REG, { admin: false });
    const app = makeApp({ replyChatIds: [String(BOOT)] });
    await app.ready();
    const r = await post(app, { message_id: 14, text: '/unassigned' }, REG, 14);
    expect(r.statusCode).toBe(200);
    expect(sent.at(-1)?.text).toMatch(/admins only/i);
    await app.close();
  });

  it('an admin registry agent is granted the admin views', async () => {
    await registerAgent('boss@hw.test', ADMIN, { admin: true });
    const app = makeApp({ replyChatIds: [String(BOOT)] });
    await app.ready();
    const r = await post(app, { message_id: 15, text: '/awaiting' }, ADMIN, 15);
    expect(r.statusCode).toBe(200);
    // Passed the gate: the awaiting list (empty here), never the lock message.
    expect(sent.at(-1)?.text).not.toMatch(/admins only/i);
    expect(sent.at(-1)?.text).toMatch(/awaiting|waiting/i);
    await app.close();
  });

  it('a bootstrap chat that is not an admin is still refused the admin views', async () => {
    const app = makeApp({ replyChatIds: [String(BOOT)] }); // BOOT is authorized to reply but has no admin flag
    await app.ready();
    const r = await post(app, { message_id: 16, text: '/unassigned' }, BOOT, 16);
    expect(r.statusCode).toBe(200);
    expect(sent.at(-1)?.text).toMatch(/admins only/i);
    await app.close();
  });

  it('duplicate registration of the same chat stays a single active mapping and remains authorized', async () => {
    await registerAgent('reg@hw.test', REG);
    await registerAgent('reg@hw.test', REG); // idempotent re-link
    const all = (await rows('agents')).filter((a) => a.telegram_chat_id === String(REG));
    expect(all).toHaveLength(1);
    const app = makeApp({ replyChatIds: [String(BOOT)] });
    await app.ready();
    const c = await seedConv('15550005');
    await seedRelay(REG, 104, c);
    const r = await replyToCard(app, REG, 104, c, 'again', 17);
    expect(r.statusCode).toBe(200);
    expect(await claimJobs()).toHaveLength(1);
    await app.close();
  });

  it('a chat-id collision keeps the first holder authorized and does not transfer it to the second agent', async () => {
    await registerAgent('first@hw.test', REG);
    // Second agent claims the SAME chat id — collision: mapping is NOT transferred (chat stays with first).
    await agentsRepo.upsertFromGb({ agentEmail: 'second@hw.test', telegramChatId: String(REG), brands: ['HW'], active: true });
    const holder = await agentsRepo.findByChatId(String(REG));
    expect(holder?.agentEmail).toBe('first@hw.test');
    const second = await agentsRepo.findByEmail('second@hw.test');
    expect(second?.telegramChatId).toBeNull(); // second got no chat mapping
    // The chat still authorizes (as the first holder); no privilege leaked to a second identity.
    const app = makeApp({ replyChatIds: [String(BOOT)] });
    await app.ready();
    const c = await seedConv('15550006');
    await seedRelay(REG, 105, c);
    const r = await replyToCard(app, REG, 105, c, 'who am i', 18);
    expect(r.statusCode).toBe(200);
    const j = await claimJobs();
    expect(j).toHaveLength(1);
    expect(j[0].payload.replyChatId).toBe(String(REG));
    await app.close();
  });

  it('a registry lookup failure fails CLOSED for unknown chats, but the bootstrap agent still works', async () => {
    const throwing = { findByChatId: async () => { throw new Error('registry/db unavailable'); } } as unknown as AgentsRepo;
    const app = makeApp({ replyChatIds: [String(BOOT)], agents: throwing });
    await app.ready();
    const c = await seedConv('15550007');
    // Unknown chat: the lookup throws -> fail closed -> dropped.
    await seedRelay(REG, 106, c);
    const bad = await replyToCard(app, REG, 106, c, 'sneak in', 19);
    expect(bad.statusCode).toBe(200);
    expect(await claimJobs()).toHaveLength(0);
    // Bootstrap chat: authorized without ever touching the registry.
    await seedRelay(BOOT, 107, c);
    const ok = await replyToCard(app, BOOT, 107, c, 'david here', 20);
    expect(ok.statusCode).toBe(200);
    expect(await claimJobs()).toHaveLength(1);
    await app.close();
  });

  it('H1: two agents cannot discover each other\'s guests by writing without replying to a card', async () => {
    const SUE = 710710;
    const LAT = 720720;
    await registerAgent('sue@hw.test', SUE);
    await registerAgent('latisha@hw.test', LAT);
    // Each agent owns one guest; Latisha's guest is the most recent inbound system-wide.
    const sueGuest = await seedConv('15551110001');
    const latGuest = await seedConv('15552220002');
    await h.db.execute(sql`update conversations set owner_email = 'sue@hw.test', assignment_state = 'assigned', last_inbound_at = '2026-01-01T00:00:00Z' where id = ${sueGuest}`);
    await h.db.execute(sql`update conversations set owner_email = 'latisha@hw.test', assignment_state = 'assigned', last_inbound_at = '2026-12-01T00:00:00Z' where id = ${latGuest}`);
    const app = makeApp({ replyChatIds: [String(BOOT)] });
    await app.ready();

    const s = await post(app, { message_id: 30, text: 'anyone there?' }, SUE, 30);
    const l = await post(app, { message_id: 31, text: 'hello?' }, LAT, 31);
    expect(s.statusCode).toBe(200);
    expect(l.statusCode).toBe(200);

    const toSue = sent.filter((m) => String(m.chatId) === String(SUE));
    const toLat = sent.filter((m) => String(m.chatId) === String(LAT));
    expect(toSue.map((m) => m.text)).toEqual(["Reply to a guest's message card to send a response."]);
    expect(toLat.map((m) => m.text)).toEqual(["Reply to a guest's message card to send a response."]);
    // Neither agent sees either guest's phone, the brand, or a conversation id.
    for (const m of [...toSue, ...toLat]) {
      expect(m.text).not.toMatch(/15551110001|15552220002|HW|#conv:/);
      expect(m.text).not.toContain(sueGuest);
      expect(m.text).not.toContain(latGuest);
    }
    // Nothing was queued and no confirm prompt was stored that could later send to someone's guest.
    expect(await claimJobs()).toHaveLength(0);
    expect((await rows('telegram_relays')).filter((r) => r.kind === 'pending_confirm')).toHaveLength(0);

    // The valid path is untouched: replying to her own card still goes through the claim gate.
    await seedRelay(SUE, 140, sueGuest);
    const ok = await replyToCard(app, SUE, 140, sueGuest, 'hi Sue\'s guest', 32);
    expect(ok.statusCode).toBe(200);
    const j = await claimJobs();
    expect(j).toHaveLength(1);
    expect(j[0].payload).toMatchObject({ conversationId: sueGuest, replyChatId: String(SUE) });
    await app.close();
  });

  it('end-to-end (live 2026-12-23 regression): an unregistered chat is offered sign-up, links, then replies', async () => {
    const NISHKA = 9103421297; // was only in TELEGRAM_REPLY_CHAT_IDS; never registered
    const app = makeApp({ replyChatIds: [String(BOOT), String(NISHKA)] });
    await app.ready();
    const c = await seedConv('15550010');
    await seedRelay(NISHKA, 150, c);
    // 1) Her reply is NOT routed to the claim gate (that is what produced "ask an admin" live) —
    //    she gets the share-number button instead.
    const before = await privatePost(app, NISHKA, { message_id: 40, text: 'hi', reply_to_message: { message_id: 150, chat: { id: NISHKA } } }, 40);
    expect(before.statusCode).toBe(200);
    expect(await claimJobs()).toHaveLength(0);
    expect(contactReqs).toEqual([{ chatId: NISHKA, text: SIGNUP_PROMPT }]);
    // 2) She shares her OWN contact -> agent-link (existing integration, unchanged).
    const link = await privatePost(app, NISHKA, { message_id: 41, contact: { phone_number: '+15550000001', user_id: NISHKA } }, 41);
    expect(link.statusCode).toBe(200);
    expect(gb.linkRequests).toEqual([{ phone: '+15550000001', chatId: String(NISHKA) }]);
    // 3) Now registered: her reply goes through the claim gate, attributed to her chat.
    await seedRelay(NISHKA, 151, c);
    const after = await privatePost(app, NISHKA, { message_id: 42, text: 'now linked', reply_to_message: { message_id: 151, chat: { id: NISHKA } } }, 42);
    expect(after.statusCode).toBe(200);
    const j = await claimJobs();
    expect(j).toHaveLength(1);
    expect(j[0].payload).toMatchObject({ conversationId: c, replyChatId: String(NISHKA) });
    await app.close();
  });

  it('ANY message (not only /start) from an unregistered private chat gets ONLY the share-number button', async () => {
    const app = makeApp({ replyChatIds: [String(BOOT)] });
    await app.ready();
    await seedConv('15550011');
    const r = await privatePost(app, OTHER, { message_id: 43, text: 'hello?' }, 43);
    expect(r.statusCode).toBe(200);
    expect(contactReqs).toEqual([{ chatId: OTHER, text: SIGNUP_PROMPT }]);
    expect(sent).toHaveLength(0); // nothing else: no guest, roster or conversation data
    expect(await claimJobs()).toHaveLength(0);
    expect(gb.linkRequests).toEqual([]); // no agent-link until they share their own contact
    await app.close();
  });

  it('the environment allowlist no longer authorizes: a TELEGRAM_REPLY_CHAT_IDS chat must link first', async () => {
    const LEGACY = 640640;
    const app = makeApp({ replyChatIds: [String(BOOT), String(LEGACY)] });
    await app.ready();
    const c = await seedConv('15550012');
    await seedRelay(LEGACY, 152, c);
    const r = await privatePost(app, LEGACY, { message_id: 44, text: 'x', reply_to_message: { message_id: 152, chat: { id: LEGACY } } }, 44);
    expect(r.statusCode).toBe(200);
    expect(await claimJobs()).toHaveLength(0);
    expect(contactReqs.map((x) => x.chatId)).toEqual([LEGACY]);
    await app.close();
  });

  it('the registry is the authority: a registered agent is never prompted to sign up', async () => {
    await registerAgent('reg@hw.test', REG);
    const app = makeApp({ replyChatIds: [String(BOOT)] });
    await app.ready();
    const r = await privatePost(app, REG, { message_id: 45, text: 'just chatting' }, 45);
    expect(r.statusCode).toBe(200);
    expect(contactReqs).toHaveLength(0);
    expect(sent.map((m) => m.text)).toEqual(["Reply to a guest's message card to send a response."]);
    await app.close();
  });

  it('a deactivated agent is not in the agent list, so it is offered sign-up (GB decides on re-link)', async () => {
    await registerAgent('gone@hw.test', REG, { active: false });
    const app = makeApp({ replyChatIds: [String(BOOT)] });
    await app.ready();
    const r = await privatePost(app, REG, { message_id: 46, text: 'hi' }, 46);
    expect(r.statusCode).toBe(200);
    expect(contactReqs.map((x) => x.chatId)).toEqual([REG]);
    expect(await claimJobs()).toHaveLength(0);
    await app.close();
  });

  it('the primary admin chat is the only environment fallback: authorized with no registry row, never prompted', async () => {
    const app = makeApp({ replyChatIds: [String(BOOT)] });
    await app.ready();
    const c = await seedConv('15550013');
    await seedRelay(BOOT, 153, c);
    const r = await privatePost(app, BOOT, { message_id: 47, text: 'david', reply_to_message: { message_id: 153, chat: { id: BOOT } } }, 47);
    expect(r.statusCode).toBe(200);
    expect(contactReqs).toHaveLength(0);
    expect(await claimJobs()).toHaveLength(1);
    await app.close();
  });

  it('a group chat is never shown the contact keyboard (Telegram only allows it in private chats)', async () => {
    const GROUP = -100777;
    const app = makeApp({ replyChatIds: [String(BOOT)] });
    await app.ready();
    const r = await post(app, { message_id: 48, text: 'hi all', chat: { id: GROUP, type: 'group' }, from: { id: 42 } }, GROUP, 48);
    expect(r.statusCode).toBe(200);
    expect(contactReqs).toHaveLength(0);
    expect(sent).toHaveLength(0);
    await app.close();
  });

  it('a registry outage neither authorizes nor prompts a non-primary chat', async () => {
    const throwing = { findByChatId: async () => { throw new Error('registry/db unavailable'); } } as unknown as AgentsRepo;
    const app = makeApp({ replyChatIds: [String(BOOT)], agents: throwing });
    await app.ready();
    const r = await privatePost(app, REG, { message_id: 49, text: 'hi' }, 49);
    expect(r.statusCode).toBe(200);
    expect(contactReqs).toHaveLength(0);
    expect(sent).toHaveLength(0);
    await app.close();
  });

  it('a failed sign-up prompt is acknowledged (200) so Telegram does not redeliver in a loop', async () => {
    const app = makeApp({ replyChatIds: [String(BOOT)], failContactRequest: true });
    await app.ready();
    const r = await privatePost(app, OTHER, { message_id: 50, text: 'hi' }, 50);
    expect(r.statusCode).toBe(200);
    await app.close();
  });

  it('end-to-end: an unauthorized chat links via the verified sign-up flow, then can use a permitted command', async () => {
    const app = makeApp({ replyChatIds: [String(BOOT)] }); // NEW is not authorized at first
    await app.ready();
    const NEW = 123123;
    const USER = 42;
    // 1) Unauthorized reply is dropped before linking.
    const c = await seedConv('15550008');
    await seedRelay(NEW, 108, c);
    const before = await replyToCard(app, NEW, 108, c, 'let me in', 21);
    expect(before.statusCode).toBe(200);
    expect(await claimJobs()).toHaveLength(0);
    // 2) The agent links by sharing their OWN contact (Telegram vouches user_id === from.id).
    const link = await post(app, { message_id: 22, from: { id: USER }, contact: { phone_number: '+15550000000', user_id: USER } }, NEW, 22);
    expect(link.statusCode).toBe(200);
    expect(gb.linkRequests).toEqual([{ phone: '+15550000000', chatId: String(NEW) }]);
    const cached = await agentsRepo.findByChatId(String(NEW));
    expect(cached?.active).toBe(true);
    // 3) The SAME chat can now drive a reply — no env change, no restart.
    await seedRelay(NEW, 109, c);
    const after = await replyToCard(app, NEW, 109, c, 'now i can reply', 23);
    expect(after.statusCode).toBe(200);
    const j = await claimJobs();
    expect(j).toHaveLength(1);
    expect(j[0].payload).toMatchObject({ conversationId: c, replyChatId: String(NEW) });
    await app.close();
  });
});
