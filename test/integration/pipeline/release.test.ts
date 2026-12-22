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
import { classifyTelegramFailure } from '../../../src/providers/telegram/errors.js';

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

  it("refuses a release from an agent who is not the current owner (Guided Boost decides: 409)", async () => {
    gb.setOwner('gbc-1', { name: 'Sue', email: SUE }); // GB's view: Sue owns the guest
    const before = gb.releases.length; // the fake persists across tests; measure the delta
    await outbox.enqueue({
      type: 'gb_release',
      payload: { conversationId: convoId, note: 'not mine', replyChatId: RAFAEL_CHAT, telegramMessageId: '12' },
      idempotencyKey: 'release:tg:other:12',
    });
    await drain(3);
    expect(gb.releases.length).toBe(before + 1); // GB consulted (the local copy may be stale) ...
    // ... GB refused, nothing changed, and Rafael is told he isn't the owner.
    expect(telegram.sends.some((x) => String(x.chatId) === RAFAEL_CHAT && /not the owner/i.test(x.text))).toBe(true);
    const convo = (await q(`select owner_email from conversations where id = '${convoId}'`))[0]!;
    expect(convo.owner_email).toBe(SUE);
  });

  it('M3: once GB released, a failing handover notice is retried on its own — release is never repeated', async () => {
    gb.setOwner('gbc-1', { name: 'Sue', email: SUE });
    gb.setGuestEmailOwner('maya@example.org', RAFAEL);
    // Rafael's chat is temporarily unreachable (transient Telegram error) exactly once.
    let failOnce = true;
    const realSend = telegram.send.bind(telegram);
    telegram.send = async (chatId, text) => {
      if (failOnce && String(chatId) === RAFAEL_CHAT) {
        failOnce = false;
        throw classifyTelegramFailure('sendMessage', 502, 'Bad Gateway');
      }
      return realSend(chatId, text);
    };
    const before = gb.releases.length;
    await outbox.enqueue({
      type: 'gb_release',
      payload: { conversationId: convoId, note: "Rafael's guest", guestEmail: 'maya@example.org', replyChatId: AGENT_CHAT, telegramMessageId: '13' },
      idempotencyKey: 'release:tg:555:13',
    });
    await drain(6);
    telegram.send = realSend;
    expect(gb.releases.length).toBe(before + 1); // released exactly ONCE despite the notice failure
    const handovers = telegram.sends.filter((x) => String(x.chatId) === RAFAEL_CHAT && /handed to you/.test(x.text));
    expect(handovers).toHaveLength(1); // delivered on retry, exactly once
    expect(telegram.sends.filter((x) => String(x.chatId) === AGENT_CHAT && /Released/.test(x.text))).toHaveLength(1);
    expect((await q(`select owner_email from conversations where id = '${convoId}'`))[0]!.owner_email).toBe(RAFAEL.email);
  });
});
