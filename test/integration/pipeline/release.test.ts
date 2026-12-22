import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { sql } from 'drizzle-orm';
import { pino } from 'pino';
import { getDb, type DbHandle } from '../../../src/db/client.js';
import { runMigrations } from '../../../src/db/migrate.js';
import { OutboxRepo } from '../../../src/outbox/repo.js';
import { HandlerRegistry } from '../../../src/outbox/registry.js';
import { OutboxWorker } from '../../../src/outbox/worker.js';
import { registerOutboundPipeline } from '../../../src/outbox/handlers/index.js';
import { ConversationsRepo } from '../../../src/db/conversations.repo.js';
import { TelegramRelaysRepo } from '../../../src/db/telegram-relays.repo.js';
import { AgentsRepo } from '../../../src/db/agents.repo.js';
import { FakeGuidedBoostClient } from '../../../src/guidedboost/fake-client.js';
import { FakeTelegram } from './helpers.js';

const AGENT_CHAT = '555'; // the releasing agent (Sue)
const SUE = 'sue@hw.test';
const RAFAEL = { name: 'Rafael', email: 'rafael@hw.test' };
const RAFAEL_CHAT = '60006';

let h: DbHandle;
let outbox: OutboxRepo;
let gb: FakeGuidedBoostClient;
let telegram: FakeTelegram;
let worker: OutboxWorker;
let conversations: ConversationsRepo;
let convoId: string;
let tick = 0;

const drain = async (rounds = 6) => {
  for (let i = 1; i <= rounds; i++) await worker.runOnce(new Date(Date.now() + ++tick * 3_600_000));
};
const q = async (text: string) =>
  ((await h.db.execute(sql.raw(text))) as unknown as { rows: Record<string, any>[] }).rows;

beforeAll(async () => {
  h = await getDb({ DATABASE_URL: 'memory://' });
  await runMigrations(h);
  outbox = new OutboxRepo(h.db);
  gb = new FakeGuidedBoostClient();
  telegram = new FakeTelegram();
  conversations = new ConversationsRepo(h.db);
  const agents = new AgentsRepo(h.db);
  await agents.upsertFromGb({ agentEmail: SUE, telegramChatId: AGENT_CHAT, brands: ['HW'], active: true });
  await agents.upsertFromGb({ agentEmail: RAFAEL.email, telegramChatId: RAFAEL_CHAT, brands: ['HW'], active: true });
  gb.setReleaseAskAgents([{ agentEmail: RAFAEL.email, name: RAFAEL.name }]);
  gb.setGuestEmailOwner('maya@example.org', RAFAEL);
  const registry = new HandlerRegistry();
  registerOutboundPipeline(registry, {
    db: h.db, outbox, gb, telegram, agentChatId: AGENT_CHAT, agents, agentEmail: SUE,
    whatsapp: { send: async () => ({ providerMessageId: 'x' }) },
  });
  worker = new OutboxWorker({
    repo: outbox, registry, alerter: { alert: async () => {} }, logger: pino({ level: 'silent' }),
    maxAttempts: 8, backoffBaseMs: 1000, pollIntervalMs: 10,
  });
});
afterAll(async () => { await h.close(); });

beforeEach(async () => {
  await h.db.execute(sql`truncate table outbox, telegram_relays, conversations cascade`);
  telegram.sends = [];
  // A conversation Sue currently owns, already identified.
  const r = await h.db.execute(
    sql`insert into conversations (brand, wa_phone, person_key, gb_conversation_id, owner_email, owner_name, assignment_state)
        values ('HW', '+15550001', 'HW:+15550001', 'gbc-1', ${SUE}, 'Sue', 'assigned') returning id`,
  );
  convoId = (r as unknown as { rows: { id: string }[] }).rows[0]!.id;
});

describe('release flow end-to-end (worker)', () => {
  it('first release asks whose guest it is, then the emailed answer routes to the right agent', async () => {
    // Step 1: /release <note> — no hint. GB asks; a pending_release is stored.
    await outbox.enqueue({
      type: 'gb_release',
      payload: { conversationId: convoId, note: "Rafael's guest", replyChatId: AGENT_CHAT, telegramMessageId: '10' },
      idempotencyKey: 'release:tg:555:10',
    });
    await drain(4);
    const pending = await q("select * from telegram_relays where kind = 'pending_release'");
    expect(pending).toHaveLength(1);
    const askMsg = telegram.sends.find((x) => /whose guest/i.test(x.text));
    expect(askMsg).toBeDefined();
    expect(askMsg!.text).toMatch(/Rafael/); // the colleague candidate is offered

    // Step 2: the agent answers with the guest's email -> released to Rafael, who is handed the guest.
    telegram.sends = [];
    await outbox.enqueue({
      type: 'gb_release',
      payload: { conversationId: convoId, note: "Rafael's guest", guestEmail: 'maya@example.org', replyChatId: AGENT_CHAT, telegramMessageId: '11' },
      idempotencyKey: 'release:tg:555:11',
    });
    await drain(4);
    const convo = (await q(`select owner_email, assignment_state from conversations where id = '${convoId}'`))[0]!;
    expect(convo.owner_email).toBe(RAFAEL.email);
    expect(convo.assignment_state).toBe('assigned');
    // Sue gets a confirmation; Rafael gets the handover note.
    expect(telegram.sends.some((x) => String(x.chatId) === AGENT_CHAT && /released/i.test(x.text))).toBe(true);
    const handover = telegram.sends.find((x) => String(x.chatId) === RAFAEL_CHAT);
    expect(handover).toBeDefined();
    expect(handover!.text).toMatch(/Rafael's guest/);
  });

  it("refuses a release from an agent who is not the current owner", async () => {
    const before = gb.releases.length; // the fake persists across tests; measure the delta
    await outbox.enqueue({
      type: 'gb_release',
      payload: { conversationId: convoId, note: 'n', replyChatId: RAFAEL_CHAT, telegramMessageId: '12' },
      idempotencyKey: 'release:tg:other:12',
    });
    await drain(3);
    expect(gb.releases.length).toBe(before); // never called GB
    expect(telegram.sends.some((x) => String(x.chatId) === RAFAEL_CHAT && /only the agent who currently has/i.test(x.text))).toBe(true);
  });
});
