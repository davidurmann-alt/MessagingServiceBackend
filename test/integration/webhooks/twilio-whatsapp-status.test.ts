import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import pino from 'pino';
import { sql } from 'drizzle-orm';
import twilio from 'twilio';
import { getDb, type DbHandle } from '../../../src/db/client.js';
import { runMigrations } from '../../../src/db/migrate.js';
import { OutboxRepo } from '../../../src/outbox/repo.js';
import { InboundEventsRepo } from '../../../src/db/inbound-events.repo.js';
import { TwilioWhatsAppProvider } from '../../../src/providers/whatsapp-twilio/provider.js';
import { buildApp } from '../../../src/http/app.js';

const TOKEN = 'twilio-auth-token';
const BASE = 'https://public.example.com';
const PATH = '/webhooks/twilio/whatsapp/status';
const URL = `${BASE}${PATH}`;

let h: DbHandle;
let app: FastifyInstance;

beforeEach(async () => {
  h = await getDb({ DATABASE_URL: 'memory://' });
  await runMigrations(h);
  app = buildApp({
    logger: pino({ level: 'silent' }),
    twilioWhatsappProvider: new TwilioWhatsAppProvider({ authToken: TOKEN, defaultBrand: 'brand' }),
    publicBaseUrl: BASE,
    db: h.db,
    inboundEventsRepo: new InboundEventsRepo(h.db),
    outboxRepo: new OutboxRepo(h.db),
  });
  await app.ready();
});
afterEach(async () => {
  await app.close();
  await h.close();
});

const rows = async (table: string) =>
  ((await h.db.execute(sql.raw(`select * from ${table}`))) as unknown as { rows: Record<string, unknown>[] }).rows;

const statusParams = (over: Record<string, string> = {}): Record<string, string> => ({
  MessageSid: 'SMoutbound1',
  MessageStatus: 'delivered',
  To: 'whatsapp:+916291764011',
  From: 'whatsapp:+17853775983',
  ...over,
});

const sign = (params: Record<string, string>) => twilio.getExpectedTwilioSignature(TOKEN, URL, params);

const post = (params: Record<string, string>, opts: { signature?: string } = {}) =>
  app.inject({
    method: 'POST',
    url: PATH,
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      ...(opts.signature !== undefined ? { 'x-twilio-signature': opts.signature } : {}),
    },
    payload: new URLSearchParams(params).toString(),
  });

describe('POST /webhooks/twilio/whatsapp/status', () => {
  it('accepts a valid signature, records the status event, and enqueues handle_whatsapp_status (mapped)', async () => {
    const p = statusParams();
    const r = await post(p, { signature: sign(p) });
    expect(r.statusCode).toBe(204);

    const ev = await rows('inbound_events');
    expect(ev).toHaveLength(1);
    expect(ev[0]!.event_key).toBe('status:SMoutbound1:delivered');
    expect(ev[0]!.kind).toBe('status');

    const jobs = await rows('outbox');
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.type).toBe('handle_whatsapp_status');
    const payload = jobs[0]!.payload as { status: { providerMessageId: string; status: string } };
    expect(payload.status).toMatchObject({ providerMessageId: 'SMoutbound1', status: 'delivered' });
  });

  it('rejects an invalid signature (403), persists nothing', async () => {
    const r = await post(statusParams(), { signature: 'nope' });
    expect(r.statusCode).toBe(403);
    expect(await rows('inbound_events')).toHaveLength(0);
    expect(await rows('outbox')).toHaveLength(0);
  });

  it('rejects a missing signature (403)', async () => {
    const r = await post(statusParams());
    expect(r.statusCode).toBe(403);
    expect(await rows('inbound_events')).toHaveLength(0);
  });

  it('maps read/failed/undelivered/queued to the internal vocabulary', async () => {
    const cases: [string, string][] = [
      ['read', 'read'],
      ['failed', 'failed'],
      ['undelivered', 'failed'],
      ['queued', 'sent'],
    ];
    for (const [twilioStatus, mapped] of cases) {
      const p = statusParams({ MessageSid: `SM_${twilioStatus}`, MessageStatus: twilioStatus });
      const r = await post(p, { signature: sign(p) });
      expect(r.statusCode).toBe(204);
      const job = (await rows('outbox')).find(
        (j) => (j.payload as { status: { providerMessageId: string } }).status.providerMessageId === `SM_${twilioStatus}`,
      );
      expect((job!.payload as { status: { status: string } }).status.status).toBe(mapped);
    }
  });

  it('acks untracked statuses without enqueuing work', async () => {
    const p = statusParams({ MessageStatus: 'accepted' });
    const r = await post(p, { signature: sign(p) });
    expect(r.statusCode).toBe(204);
    expect(await rows('inbound_events')).toHaveLength(0);
    expect(await rows('outbox')).toHaveLength(0);
  });

  it('acks a callback missing MessageSid without work', async () => {
    const p: Record<string, string> = { MessageStatus: 'delivered', To: 'whatsapp:+916291764011' };
    const r = await post(p, { signature: sign(p) });
    expect(r.statusCode).toBe(204);
    expect(await rows('inbound_events')).toHaveLength(0);
  });

  it('is idempotent across duplicate status callbacks (same sid+status)', async () => {
    const p = statusParams();
    const sig = sign(p);
    expect((await post(p, { signature: sig })).statusCode).toBe(204);
    expect((await post(p, { signature: sig })).statusCode).toBe(204);
    expect(await rows('inbound_events')).toHaveLength(1);
    expect(await rows('outbox')).toHaveLength(1);
  });
});
