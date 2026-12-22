import { sql } from 'drizzle-orm';
import { pino } from 'pino';
import { getDb, type DbHandle } from '../../../src/db/client.js';
import { runMigrations } from '../../../src/db/migrate.js';
import { OutboxRepo } from '../../../src/outbox/repo.js';
import { HandlerRegistry } from '../../../src/outbox/registry.js';
import { OutboxWorker } from '../../../src/outbox/worker.js';
import { registerInboundPipeline } from '../../../src/outbox/handlers/index.js';
import { FakeGuidedBoostClient } from '../../../src/guidedboost/fake-client.js';
import type { TelegramSender } from '../../../src/outbox/handlers/relay-to-telegram.js';
import type { InboundMessage } from '../../../src/providers/provider.types.js';

export const CHAT = '-1001';

export class FakeTelegram implements TelegramSender {
  sends: { chatId: number | string; text: string }[] = [];
  edits: { chatId: number | string; messageId: number; text: string }[] = [];
  failEdit = false;
  private seq = 100;
  async send(chatId: number | string, text: string) {
    this.sends.push({ chatId, text });
    return { messageId: ++this.seq };
  }
  async editMessage(chatId: number | string, messageId: number, text: string) {
    if (this.failEdit) throw new Error('edit failed');
    this.edits.push({ chatId, messageId, text });
  }
}

export async function setup(opts: { relayChatIds?: string[] } = {}) {
  const h: DbHandle = await getDb({ DATABASE_URL: 'memory://' });
  await runMigrations(h);
  const outbox = new OutboxRepo(h.db);
  const gb = new FakeGuidedBoostClient();
  const telegram = new FakeTelegram();
  const registry = new HandlerRegistry();
  // The relay's identify-wait window runs on THIS clock (real time unless a test advances it), while
  // `drain` advances the worker's clock by hours only to get past retry backoff.
  let offsetMs = 0;
  const clock = {
    now: () => new Date(Date.now() + offsetMs),
    advance: (ms: number) => { offsetMs += ms; },
  };
  registerInboundPipeline(registry, {
    db: h.db,
    outbox,
    gb,
    telegram,
    agentChatId: CHAT,
    relayChatIds: opts.relayChatIds,
    now: clock.now,
    startedAt: new Date(),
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
  const reset = async () => {
    await h.db.execute(sql`truncate table outbox, telegram_relays, messages, conversations, inbound_events cascade`);
    telegram.sends = [];
    telegram.edits = [];
    telegram.failEdit = false;
    offsetMs = 0;
  };
  /** Run the worker repeatedly, advancing the clock so backoff never blocks. */
  let tick = 0;
  const drain = async (rounds = 6) => {
    for (let i = 1; i <= rounds; i++) await worker.runOnce(new Date(Date.now() + ++tick * 3_600_000));
  };
  const q = async (text: string) =>
    ((await h.db.execute(sql.raw(text))) as unknown as { rows: Record<string, unknown>[] }).rows;
  return { h, outbox, gb, telegram, registry, worker, reset, drain, q, clock };
}

export const inbound = (over: Partial<InboundMessage> = {}): InboundMessage => ({
  provider: 'whatsapp',
  providerMessageId: 'wamid.1',
  from: '+1 555 0100',
  brand: 'Himalayan Wonders',
  text: 'Hello there',
  timestamp: '1700000000',
  raw: {},
  ...over,
});
