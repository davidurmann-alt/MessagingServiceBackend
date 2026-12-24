/**
 * End-to-end agent lifecycle over the REAL app + REAL outbox worker + PGlite, with a registered
 * multi-agent roster. Guided Boost, Telegram and WhatsApp are captured fakes; the fake GB enforces the
 * relay-log rule that broke live (conversation_id must be the one identify returned).
 *
 * Covers messaging.md: who is shown a message (brand_agents, owner, travelling_now -> urgent), claim
 * first-come + "tell the others the guest is taken", duplicate claims, agent replies, release with the
 * ask loop and a replyable handover, the unanswered alert (cases 4/5), agent sign-up, duplicate
 * Telegram webhooks, and the relay log carrying GB's conversation id for every line.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import pino from 'pino';
import { sql } from 'drizzle-orm';
import { getDb, type DbHandle } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { OutboxRepo } from '../../src/outbox/repo.js';
import { HandlerRegistry } from '../../src/outbox/registry.js';
import { OutboxWorker } from '../../src/outbox/worker.js';
import { registerInboundPipeline, registerOutboundPipeline } from '../../src/outbox/handlers/index.js';
import { FakeGuidedBoostClient } from '../../src/guidedboost/fake-client.js';
import { GuidedBoostHttpError, type Routing } from '../../src/guidedboost/client.js';
import { ConversationsRepo } from '../../src/db/conversations.repo.js';
import { TelegramRelaysRepo } from '../../src/db/telegram-relays.repo.js';
import { AgentsRepo } from '../../src/db/agents.repo.js';
import { TelegramProvider } from '../../src/providers/telegram/provider.js';
import { buildApp } from '../../src/http/app.js';
import { FakeTelegram, inbound } from '../integration/pipeline/helpers.js';
import { SIGNUP_PROMPT } from '../../src/usecases/handle-agent-signup.js';

const SECRET = 'lifecycle-tg-secret';
const DAVID = { chat: 555, email: 'davidurmann@hw.test', name: 'David' }; // primary admin chat
const SUE = { chat: 7001, email: 'sue@hw.test', name: 'Sue' };
const RAF = { chat: 7002, email: 'rafael@hw.test', name: 'Rafael' };
const PABLO = { chat: 7003, email: 'pablo@hw.test', name: 'Pablo' };
const ref = (a: { email: string; name: string }) => ({ agentEmail: a.email, name: a.name });

let h: DbHandle;
let gb: FakeGuidedBoostClient;
let telegram: FakeTelegram; // worker-side sends (cards, notices)
let routeSends: { chatId: number | string; text: string; messageId: number; contact?: boolean }[]; // webhook-side
let waSends: { to: string; text: string }[];
let worker: OutboxWorker;
let app: FastifyInstance;
let agentsRepo: AgentsRepo;
let outbox: OutboxRepo;
let routing: (owner: { email: string } | null) => Partial<Routing> | undefined;
let tick = 0;
let routeSeq = 50_000;
let updateSeq = 1;
let waSeq = 0;

const drain = async (rounds = 10) => {
  for (let i = 0; i < rounds; i++) await worker.runOnce(new Date(Date.now() + ++tick * 3_600_000));
};
const q = async (text: string) =>
  ((await h.db.execute(sql.raw(text))) as unknown as { rows: Record<string, any>[] }).rows;
const jobs = (type: string) => q(`select * from outbox where type = '${type}' order by created_at`);
const sendsTo = (a: { chat: number }) => telegram.sends.filter((s) => String(s.chatId) === String(a.chat));

/** One guest message arriving from WhatsApp (as the inbound webhook would enqueue it). */
const guestSays = async (text: string, phone = '+1 555 0100') => {
  const m = inbound({ providerMessageId: `wamid.in.${++waSeq}`, from: phone, text });
  await outbox.enqueue({ type: 'process_inbound_whatsapp', payload: { inboundEventId: `e${waSeq}`, message: m }, idempotencyKey: `msg:${m.providerMessageId}` });
  await drain();
};

/** The Telegram message id of the card (relay row) an agent holds for the latest conversation. */
const cardOf = async (a: { chat: number }) => {
  const [row] = await q(`select telegram_message_id from telegram_relays where kind = 'relay' and telegram_chat_id = '${a.chat}' order by created_at desc limit 1`);
  return row ? Number(row.telegram_message_id) : undefined;
};

const postTelegram = (update: unknown) =>
  app.inject({
    method: 'POST',
    url: '/webhooks/telegram',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': SECRET },
    payload: JSON.stringify(update),
  });
const tgUpdate = (chat: number, message: Record<string, unknown>) => ({
  update_id: updateSeq++,
  message: { message_id: updateSeq * 10, chat: { id: chat, type: 'private' }, from: { id: chat }, date: 1, ...message },
});
/** An agent replies to a given bot message in their chat. */
const replyTo = (a: { chat: number }, messageId: number, text: string) =>
  postTelegram(tgUpdate(a.chat, { text, reply_to_message: { message_id: messageId, chat: { id: a.chat } } }));

beforeAll(async () => {
  h = await getDb({ DATABASE_URL: 'memory://' });
  await runMigrations(h);
});
afterAll(async () => {
  await app?.close();
  await h.close();
});

beforeEach(async () => {
  tick = 0; // the worker clock: each drain round runs 1h further ahead (scheduled jobs come due)
  await h.db.execute(sql`truncate table outbox, telegram_relays, messages, conversations, inbound_events, agents cascade`);
  agentsRepo = new AgentsRepo(h.db);
  for (const a of [DAVID, SUE, RAF, PABLO]) {
    await agentsRepo.upsertFromGb({ agentEmail: a.email, displayName: a.name, telegramChatId: String(a.chat), brands: ['HW'], active: true });
  }
  await agentsRepo.setAdmins([DAVID.email]);
  outbox = new OutboxRepo(h.db);
  gb = new FakeGuidedBoostClient();
  // Default GB routing: an unowned guest goes to every agent of the brand (Sue and Rafael).
  routing = (owner) => (owner ? undefined : { to: 'brand_agents', recipients: [ref(SUE), ref(RAF)] });
  gb.routingFor = ({ owner }) => routing(owner);
  gb.setReleaseAskAgents([ref(RAF), ref(PABLO)]);
  telegram = new FakeTelegram();
  routeSends = [];
  waSends = [];
  const registry = new HandlerRegistry();
  const deps = { db: h.db, outbox, gb, telegram, agentChatId: String(DAVID.chat), agents: agentsRepo, startedAt: new Date() };
  registerInboundPipeline(registry, deps);
  registerOutboundPipeline(registry, {
    ...deps,
    whatsapp: { send: async (m) => { waSends.push(m); return { providerMessageId: `wamid.out.${waSends.length}` }; } },
  });
  worker = new OutboxWorker({ repo: outbox, registry, alerter: { alert: async () => {} }, logger: pino({ level: 'silent' }), maxAttempts: 8, backoffBaseMs: 1000, pollIntervalMs: 10 });
  const provider = new TelegramProvider({ botToken: 'bt', webhookSecret: SECRET });
  provider.send = async (chatId, text) => { const messageId = ++routeSeq; routeSends.push({ chatId, text, messageId }); return { messageId }; };
  provider.sendContactRequest = async (chatId, text) => { const messageId = ++routeSeq; routeSends.push({ chatId, text, messageId, contact: true }); return { messageId }; };
  provider.sendRemovingKeyboard = async (chatId, text) => { const messageId = ++routeSeq; routeSends.push({ chatId, text, messageId }); return { messageId }; };
  await app?.close();
  app = buildApp({
    logger: pino({ level: 'silent' }),
    db: h.db,
    outboxRepo: outbox,
    telegramProvider: provider,
    conversationsRepo: new ConversationsRepo(h.db),
    telegramRelaysRepo: new TelegramRelaysRepo(h.db),
    agentsRepo,
    gb,
    agentChatId: String(DAVID.chat),
  });
  await app.ready();
});

describe('WhatsApp -> Telegram: who is shown a message', () => {
  it('an unowned guest is shown to every brand agent, each in their own chat, and nobody else', async () => {
    await guestSays('Hi! Is the March trek open?');
    expect(sendsTo(SUE)).toHaveLength(1);
    expect(sendsTo(RAF)).toHaveLength(1);
    expect(sendsTo(PABLO)).toHaveLength(0);
    expect(sendsTo(DAVID)).toHaveLength(0); // no admin fallback once routing resolved
    expect(await jobs('gb_relay_log').then((r) => r.filter((j) => j.state === 'dead'))).toEqual([]);
  });

  it('travelling_now: the card also goes at once to routing.urgent.recipients (owner, David, Pablo) — never every agent', async () => {
    routing = () => ({ to: 'owner', recipients: [ref(SUE)], travellingNow: true, urgent: { recipients: [ref(SUE), ref(DAVID), ref(PABLO)] } });
    await guestSays('Our jeep broke down near Lukla!');
    expect(sendsTo(SUE)).toHaveLength(1); // deduped: Sue is in both lists
    expect(sendsTo(DAVID)).toHaveLength(1);
    expect(sendsTo(PABLO)).toHaveLength(1);
    expect(sendsTo(RAF)).toHaveLength(0);
  });

  it('without travelling_now, urgent recipients are NOT shown the message (urgency is the assistant\'s call)', async () => {
    routing = () => ({ to: 'owner', recipients: [ref(SUE)], travellingNow: false, urgent: { recipients: [ref(SUE), ref(DAVID), ref(PABLO)] } });
    await guestSays('A normal question');
    expect(sendsTo(SUE)).toHaveLength(1);
    expect(sendsTo(DAVID)).toHaveLength(0);
    expect(sendsTo(PABLO)).toHaveLength(0);
  });
});

describe('claim, ownership, duplicate claims and replies', () => {
  it('first reply claims; the reply reaches the guest; the other agent is told the guest is taken', async () => {
    await guestSays('Hi there');
    const r = await replyTo(SUE, (await cardOf(SUE))!, 'Hello! Yes, March is open.');
    expect(r.statusCode).toBe(200);
    await drain();
    expect(gb.claims.map((c) => c.agentEmail)).toEqual([SUE.email]);
    expect(waSends.map((w) => w.text)).toEqual(['Hello! Yes, March is open.']);
    expect(sendsTo(RAF).at(-1)?.text).toMatch(/sue has this guest now/i);
    expect(sendsTo(SUE).some((s) => /has this guest now/.test(s.text))).toBe(false); // not the winner
    // GB has the outbound attributed to Sue.
    const out = gb.records.filter((x) => x.direction === 'outbound');
    expect(out).toHaveLength(1);
    expect((out[0]!.req as { agentEmail?: string }).agentEmail).toBe(SUE.email);
  });

  it('a second agent replying after the claim gets 409: NOT sent, told who has the guest', async () => {
    await guestSays('Hi there');
    const rafCard = (await cardOf(RAF))!;
    await replyTo(SUE, (await cardOf(SUE))!, 'Mine!');
    await drain();
    await replyTo(RAF, rafCard, 'Also mine?');
    await drain();
    expect(waSends.map((w) => w.text)).toEqual(['Mine!']);
    expect(sendsTo(RAF).at(-1)?.text).toMatch(/sue has this guest — your reply was not sent/i);
  });

  it('the owner replying again is "already": relayed, and nobody is told "taken" twice', async () => {
    await guestSays('Hi there');
    const card = (await cardOf(SUE))!;
    await replyTo(SUE, card, 'First');
    await drain();
    await replyTo(SUE, card, 'Second');
    await drain();
    expect(waSends.map((w) => w.text)).toEqual(['First', 'Second']);
    expect(sendsTo(RAF).filter((s) => /has this guest now/.test(s.text))).toHaveLength(1);
  });

  it('a duplicated Telegram webhook (same update delivered twice) claims and sends exactly once', async () => {
    await guestSays('Hi there');
    const update = tgUpdate(SUE.chat, { text: 'Only once please', reply_to_message: { message_id: (await cardOf(SUE))!, chat: { id: SUE.chat } } });
    expect((await postTelegram(update)).statusCode).toBe(200);
    expect((await postTelegram(update)).statusCode).toBe(200);
    await drain();
    expect(gb.claims).toHaveLength(1);
    expect(waSends.map((w) => w.text)).toEqual(['Only once please']);
  });

  it('a later message from a claimed guest goes to the owner alone', async () => {
    await guestSays('Hi there');
    await replyTo(SUE, (await cardOf(SUE))!, 'Hello');
    await drain();
    const before = { sue: sendsTo(SUE).length, raf: sendsTo(RAF).length };
    await guestSays('Thanks! One more question');
    expect(sendsTo(SUE).length).toBe(before.sue + 1);
    expect(sendsTo(RAF).length).toBe(before.raf);
  });
});

describe('release: ask loop and replyable handover', () => {
  it('owner releases with a note; answers "unknown"; the pool gets a handover they can claim by answering', async () => {
    await guestSays('Hi there');
    const sueCard = (await cardOf(SUE))!;
    await replyTo(SUE, sueCard, 'Hello');
    await drain();
    // /release on the card -> GB asks whose guest this is.
    await replyTo(SUE, sueCard, '/release This is not my guest, wrong enquiry');
    await drain();
    const ask = sendsTo(SUE).at(-1)!;
    expect(ask.text).toMatch(/Whose guest is this\?/);
    const [askRow] = await q(`select telegram_message_id from telegram_relays where kind = 'pending_release' and telegram_chat_id = '${SUE.chat}'`);
    await replyTo(SUE, Number(askRow!.telegram_message_id), 'unknown');
    await drain();
    expect(sendsTo(SUE).at(-1)?.text).toMatch(/Released\. Back to the team/);
    // Handover to the pool (Rafael and Pablo), each replyable.
    const handover = sendsTo(PABLO).find((s) => /Guest handed to you/.test(s.text));
    expect(handover?.text).toContain('This is not my guest, wrong enquiry');
    expect(sendsTo(RAF).some((s) => /Guest handed to you/.test(s.text))).toBe(true);
    // Pablo answers the handover -> claim -> the reply reaches the guest.
    const pabloCard = (await cardOf(PABLO))!;
    waSends.length = 0;
    await replyTo(PABLO, pabloCard, 'Hi, I can help you with that.');
    await drain();
    expect(gb.claims.at(-1)?.agentEmail).toBe(PABLO.email);
    expect(waSends.map((w) => w.text)).toEqual(['Hi, I can help you with that.']);
    // Rafael (who also got the handover) is told Pablo has the guest.
    expect(sendsTo(RAF).at(-1)?.text).toMatch(/pablo has this guest now/i);
  });

  it('a non-owner cannot release (GB 409) and is told so', async () => {
    await guestSays('Hi there');
    const rafCard = (await cardOf(RAF))!;
    await replyTo(SUE, (await cardOf(SUE))!, 'Hello');
    await drain();
    await replyTo(RAF, rafCard, '/release not mine either, really');
    await drain();
    await replyTo(RAF, rafCard, 'unknown');
    await drain();
    expect(gb.releases.every((r) => r.agentEmail === RAF.email)).toBe(true);
    expect(sendsTo(RAF).some((s) => /can't release this guest|no longer shows you/i.test(s.text)) || routeSends.some((s) => String(s.chatId) === String(RAF.chat) && /match/i.test(s.text))).toBe(true);
  });
});

describe('unanswered alert (routing.unanswered, cases 4 and 5)', () => {
  const unansweredRouting = (owner: { email: string } | null): Partial<Routing> =>
    owner
      ? { to: 'owner', recipients: [ref(SUE)], unanswered: { afterMinutes: 960, tell: [ref(DAVID), ref(PABLO)] } }
      : { to: 'brand_agents', recipients: [ref(SUE)], unanswered: { afterMinutes: 960, tell: [ref(DAVID), ref(PABLO)] } };

  it('tells David and Pablo once when a guest message sits unanswered, with first name, owner and CRM link', async () => {
    routing = unansweredRouting;
    gb.identifyExtras = { guestFirstName: 'Maya', crmUrl: 'https://crm.example/leads/1' };
    await guestSays('Is my booking confirmed?');
    await guestSays('Hello? Anyone?'); // same unanswered stretch: still ONE alert
    await drain(4);
    for (const admin of [DAVID, PABLO]) {
      const alerts = sendsTo(admin).filter((s) => /is unanswered/.test(s.text));
      expect(alerts).toHaveLength(1);
      expect(alerts[0]!.text).toContain('Maya');
      expect(alerts[0]!.text).toContain('https://crm.example/leads/1');
    }
    expect(sendsTo(RAF).some((s) => /is unanswered/.test(s.text))).toBe(false); // tell list only
  });

  it('no alert when the agent replied in time', async () => {
    routing = unansweredRouting;
    await guestSays('Is my booking confirmed?');
    // Sue answers before the (scheduled) check runs: the check is in the future until drain advances.
    await replyTo(SUE, (await cardOf(SUE))!, 'Yes, it is!');
    await drain();
    expect([...sendsTo(DAVID), ...sendsTo(PABLO)].some((s) => /is unanswered/.test(s.text))).toBe(false);
  });

  it('no unanswered check at all for cases without routing.unanswered (1-3)', async () => {
    await guestSays('Hi');
    expect(await jobs('unanswered_check')).toHaveLength(0);
  });
});

describe('agent onboarding (sign-up) end to end', () => {
  it('an unregistered agent writes anything, gets only the share button, shares their own number and is linked', async () => {
    const NEW = 7999;
    await postTelegram(tgUpdate(NEW, { text: 'hello bot' }));
    expect(routeSends.filter((s) => String(s.chatId) === String(NEW))).toEqual([expect.objectContaining({ contact: true, text: SIGNUP_PROMPT })]);
    await postTelegram(tgUpdate(NEW, { contact: { phone_number: '+15550007999', user_id: NEW } }));
    expect(gb.linkRequests).toEqual([{ phone: '+15550007999', chatId: String(NEW) }]);
    expect((await agentsRepo.findByChatId(String(NEW)))?.active).toBe(true);
    // The linking exchange is in the relay log (no phone number in it).
    await drain();
    const lines = gb.relayLog.filter((l) => l.chatId === String(NEW));
    expect(lines.map((l) => `${l.direction}:${l.kind}`).sort()).toEqual(['from_agent:signup', 'to_agent:signup']);
    expect(JSON.stringify(lines)).not.toContain('5550007999');
  });
});

describe('failures, retries, redelivery and recovery in the claim flow', () => {
  it('GB 5xx on claim: retried, then the reply is sent exactly once and the others told once', async () => {
    await guestSays('Hi there');
    const real = gb.claimGuest.bind(gb);
    let fails = 2;
    gb.claimGuest = async (req) => {
      if (fails-- > 0) throw new GuidedBoostHttpError(502, 'Guided Boost POST /api/messaging/claim failed: 502', true);
      return real(req);
    };
    await replyTo(SUE, (await cardOf(SUE))!, 'Hello after a blip');
    await drain();
    expect(waSends.map((w) => w.text)).toEqual(['Hello after a blip']);
    expect(sendsTo(RAF).filter((s) => /has this guest now/.test(s.text))).toHaveLength(1);
    const [claimJob] = await jobs('gb_claim');
    expect(claimJob!.state).toBe('succeeded');
    expect(claimJob!.attempts).toBe(2);
  });

  it('Telegram failing for the "taken" notice never blocks the reply; the notice is retried and arrives', async () => {
    await guestSays('Hi there');
    const realSend = telegram.send.bind(telegram);
    let fails = 1;
    telegram.send = async (chatId, text) => {
      if (String(chatId) === String(RAF.chat) && /has this guest now/.test(text) && fails-- > 0) throw new Error('telegram 502');
      return realSend(chatId, text);
    };
    await replyTo(SUE, (await cardOf(SUE))!, 'Hello');
    await drain();
    expect(waSends.map((w) => w.text)).toEqual(['Hello']);
    expect(sendsTo(RAF).filter((s) => /has this guest now/.test(s.text))).toHaveLength(1);
  });

  it('GB failing the relay log never blocks a card or a reply; the record is retried and lands once', async () => {
    const real = gb.recordRelayMessage.bind(gb);
    let fails = 3;
    gb.recordRelayMessage = async (req) => {
      if (fails-- > 0) throw new GuidedBoostHttpError(500, 'relay-messages 500', true);
      return real(req);
    };
    await guestSays('Hi there');
    expect(sendsTo(SUE)).toHaveLength(1); // the card was delivered regardless
    await replyTo(SUE, (await cardOf(SUE))!, 'Hello');
    await drain();
    expect(waSends.map((w) => w.text)).toEqual(['Hello']);
    const cardLogs = gb.relayLog.filter((l) => l.kind === 'card');
    expect(cardLogs).toHaveLength(2); // Sue's and Rafael's card, each once
    expect((await jobs('gb_relay_log')).filter((j) => j.state !== 'succeeded')).toEqual([]);
  });

  it('a claim job redelivered after a crash (re-run) never sends the reply or the "taken" notice twice', async () => {
    await guestSays('Hi there');
    await replyTo(SUE, (await cardOf(SUE))!, 'Hello once');
    await drain();
    // Simulate a worker that died after doing the work but before marking the job done.
    await h.db.execute(sql`update outbox set state = 'pending', next_attempt_at = now() where type in ('gb_claim', 'wa_send_outbound', 'telegram_notify')`);
    await drain();
    expect(waSends.map((w) => w.text)).toEqual(['Hello once']);
    expect(sendsTo(RAF).filter((s) => /has this guest now/.test(s.text)).length).toBeLessThanOrEqual(2); // notice: at-least-once
    expect(await jobs('wa_send_outbound')).toHaveLength(1);
  });

  it('a guest message duplicated by WhatsApp produces one card per agent, not two', async () => {
    const m = inbound({ providerMessageId: 'wamid.dup.1', text: 'dup?' });
    for (let i = 0; i < 2; i++) {
      await outbox.enqueue({ type: 'process_inbound_whatsapp', payload: { inboundEventId: `dup${i}`, message: m }, idempotencyKey: `msg:${m.providerMessageId}` });
    }
    await drain();
    expect(sendsTo(SUE)).toHaveLength(1);
    expect(sendsTo(RAF)).toHaveLength(1);
  });
});

describe('relay log: every bot↔agent line, with GB\'s conversation and lead ids', () => {
  it('cards, replies, claim notices, release questions and handovers are all logged; none dead; ids are GB\'s', async () => {
    await guestSays('Hi there');
    const sueCard = (await cardOf(SUE))!;
    await replyTo(SUE, sueCard, 'Hello');
    await drain();
    await replyTo(SUE, sueCard, '/release wrong person, sorry');
    await drain();
    const [askRow] = await q(`select telegram_message_id from telegram_relays where kind = 'pending_release'`);
    await replyTo(SUE, Number(askRow!.telegram_message_id), 'unknown');
    await drain();

    const dead = (await jobs('gb_relay_log')).filter((j) => j.state === 'dead');
    expect(dead).toEqual([]);
    const [convo] = await q('select id, gb_conversation_id, latest_gb_lead_id from conversations');
    const kinds = new Set(gb.relayLog.map((l) => `${l.direction}:${l.kind}`));
    for (const k of ['to_agent:card', 'from_agent:reply', 'to_agent:claim', 'from_agent:command', 'to_agent:question', 'to_agent:release']) {
      expect(kinds, k).toContain(k);
    }
    for (const l of gb.relayLog.filter((x) => x.conversationId)) {
      expect(l.conversationId).toBe(convo!.gb_conversation_id);
      expect(l.conversationId).not.toBe(convo!.id);
      expect(l.leadId).toBe(convo!.latest_gb_lead_id);
    }
  });
});
