import type { FastifyInstance } from 'fastify';
import pino from 'pino';
import { sql } from 'drizzle-orm';
import { getDb } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { OutboxRepo } from '../../src/outbox/repo.js';
import { HandlerRegistry } from '../../src/outbox/registry.js';
import { OutboxWorker } from '../../src/outbox/worker.js';
import { registerInboundPipeline, registerOutboundPipeline } from '../../src/outbox/handlers/index.js';
import { FakeGuidedBoostClient } from '../../src/guidedboost/fake-client.js';
import { InboundEventsRepo } from '../../src/db/inbound-events.repo.js';
import { ConversationsRepo } from '../../src/db/conversations.repo.js';
import { TelegramRelaysRepo } from '../../src/db/telegram-relays.repo.js';
import { WhatsAppCloudProvider } from '../../src/providers/whatsapp/provider.js';
import { TelegramProvider } from '../../src/providers/telegram/provider.js';
import { buildApp } from '../../src/http/app.js';
import { FakeTelegram } from '../integration/pipeline/helpers.js';
import { WA_SECRET, WA_VERIFY_TOKEN, signMeta } from './fixtures/meta.js';
import { TG_SECRET, AGENT_CHAT } from './fixtures/telegram.js';

/** Boots the real app + real worker over one PGlite; Meta send and Telegram are captured fakes. */
export async function bootE2E() {
  const h = await getDb({ DATABASE_URL: 'memory://' });
  await runMigrations(h);
  const outbox = new OutboxRepo(h.db);
  const gb = new FakeGuidedBoostClient();
  const telegram = new FakeTelegram();
  const waSends: { to: string; text: string }[] = [];
  const registry = new HandlerRegistry();
  const agentChatId = String(AGENT_CHAT);
  // The relay's identify-wait window runs on this clock (real time unless a test advances it).
  let offsetMs = 0;
  const clock = { now: () => new Date(Date.now() + offsetMs), advance: (ms: number) => { offsetMs += ms; } };
  registerInboundPipeline(registry, { db: h.db, outbox, gb, telegram, agentChatId, now: clock.now, startedAt: new Date() });
  registerOutboundPipeline(registry, {
    db: h.db,
    outbox,
    gb,
    telegram,
    agentChatId,
    // As in a real deployment (GUIDED_BOOST_AGENT_EMAIL): the primary agent must be identifiable, or
    // their reply can't be claimed and — per the contract (relay only on a won claim) — isn't sent.
    agentEmail: 'david@hw.test',
    whatsapp: {
      send: async (m) => {
        waSends.push(m);
        return { providerMessageId: `wamid.out.${waSends.length}` };
      },
    },
  });
  const worker = new OutboxWorker({
    repo: outbox,
    registry,
    alerter: { alert: async () => {} },
    logger: pino({ level: 'silent' }),
    maxAttempts: 8,
    backoffBaseMs: 1000,
    pollIntervalMs: 10,
  });
  const tgProvider = new TelegramProvider({ botToken: 'bt', webhookSecret: TG_SECRET });
  tgProvider.send = async () => ({ messageId: 1 }); // route-level notices only; not under test
  const app: FastifyInstance = buildApp({
    logger: pino({ level: 'silent' }),
    db: h.db,
    whatsappProvider: new WhatsAppCloudProvider({
      phoneNumberId: 'pnid-1',
      accessToken: 't',
      appSecret: WA_SECRET,
      verifyToken: WA_VERIFY_TOKEN,
      defaultBrand: 'Himalayan Wonders',
    }),
    inboundEventsRepo: new InboundEventsRepo(h.db),
    outboxRepo: outbox,
    telegramProvider: tgProvider,
    conversationsRepo: new ConversationsRepo(h.db),
    telegramRelaysRepo: new TelegramRelaysRepo(h.db),
    agentChatId,
  });
  await app.ready();

  let tick = 0;
  /** Run the worker repeatedly, advancing the clock so backoff never blocks. */
  const drain = async (rounds = 8) => {
    for (let i = 0; i < rounds; i++) await worker.runOnce(new Date(Date.now() + ++tick * 3_600_000));
  };
  const q = async (text: string) =>
    ((await h.db.execute(sql.raw(text))) as unknown as { rows: Record<string, any>[] }).rows;
  const postMeta = (body: unknown) => {
    const raw = JSON.stringify(body);
    return app.inject({
      method: 'POST',
      url: '/webhooks/whatsapp',
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': signMeta(raw) },
      payload: raw,
    });
  };
  const postTelegram = (body: unknown) =>
    app.inject({
      method: 'POST',
      url: '/webhooks/telegram',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': TG_SECRET },
      payload: JSON.stringify(body),
    });
  const close = async () => {
    await app.close();
    await h.close();
  };
  const reset = async () => {
    await h.db.execute(sql`truncate table outbox, telegram_relays, messages, conversations, inbound_events cascade`);
    telegram.sends = [];
    telegram.edits = [];
    waSends.length = 0;
    offsetMs = 0;
  };
  return { h, app, gb, telegram, waSends, drain, q, postMeta, postTelegram, close, reset, clock };
}
export type E2E = Awaited<ReturnType<typeof bootE2E>>;
