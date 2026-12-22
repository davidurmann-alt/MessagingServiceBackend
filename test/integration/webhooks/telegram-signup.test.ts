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

const SECRET = 'tg-secret';
const NEWCHAT = 424242; // a brand-new agent, NOT reply-authorized
const USER = 777;

let h: DbHandle;
let app: FastifyInstance;
let agentsRepo: AgentsRepo;
let gb: FakeGuidedBoostClient;
let contactReqs: { chatId: number | string; text: string }[];
let keyboardRemovals: { chatId: number | string; text: string }[];

beforeAll(async () => {
  h = await getDb({ DATABASE_URL: 'memory://' });
  await runMigrations(h);
});
afterAll(async () => {
  await app.close();
  await h.close();
});

beforeEach(async () => {
  contactReqs = [];
  keyboardRemovals = [];
  await h.db.execute(sql`delete from agents`);
  gb = new FakeGuidedBoostClient();
  agentsRepo = new AgentsRepo(h.db);
  const provider = new TelegramProvider({ botToken: 'bt', webhookSecret: SECRET });
  provider.sendContactRequest = async (chatId, text) => { contactReqs.push({ chatId, text }); return { messageId: 1 }; };
  provider.sendRemovingKeyboard = async (chatId, text) => { keyboardRemovals.push({ chatId, text }); return { messageId: 2 }; };
  app = buildApp({
    logger: pino({ level: 'silent' }),
    db: h.db,
    outboxRepo: new OutboxRepo(h.db),
    telegramProvider: provider,
    conversationsRepo: new ConversationsRepo(h.db),
    telegramRelaysRepo: new TelegramRelaysRepo(h.db),
    agentsRepo,
    gb,
    agentChatId: '555',
    replyChatIds: ['555'], // NEWCHAT is deliberately NOT here
  });
  await app.ready();
});

const post = (message: Record<string, unknown>, chatId: number, updateId = 1) =>
  app.inject({
    method: 'POST',
    url: '/webhooks/telegram',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': SECRET },
    payload: JSON.stringify({ update_id: updateId, message: { chat: { id: chatId }, date: 1, ...message } }),
  });

describe('telegram agent sign-up', () => {
  it('a brand-new (unauthorized) chat can /start and is prompted to share a contact', async () => {
    const r = await post({ message_id: 1, text: '/start', from: { id: USER } }, NEWCHAT);
    expect(r.statusCode).toBe(200);
    expect(contactReqs).toHaveLength(1);
    expect(contactReqs[0]!.chatId).toBe(NEWCHAT);
  });

  it('sharing an OWN contact links the agent and caches the mapping (bypasses reply allowlist)', async () => {
    gb.setOwner('noop', { name: 'x', email: 'x' }); // ensure fake is usable; linkAgent default links:true
    const r = await post(
      { message_id: 2, from: { id: USER }, contact: { phone_number: '+15550009999', user_id: USER } },
      NEWCHAT,
    );
    expect(r.statusCode).toBe(200);
    expect(gb.linkRequests).toEqual([{ phone: '+15550009999', chatId: String(NEWCHAT) }]);
    expect(keyboardRemovals[0]!.text).toMatch(/linked/i);
    // local registry now maps the linked agent's email to this chat
    const cached = await agentsRepo.findByChatId(String(NEWCHAT));
    expect(cached?.telegramChatId).toBe(String(NEWCHAT));
  });

  it('a forwarded contact (user_id != from.id) is refused and GB is never called', async () => {
    const r = await post(
      { message_id: 3, from: { id: USER }, contact: { phone_number: '+1999', user_id: 111 } },
      NEWCHAT,
    );
    expect(r.statusCode).toBe(200);
    expect(gb.linkRequests).toHaveLength(0);
    expect(keyboardRemovals[0]!.text).toMatch(/your own number/i);
  });
});
