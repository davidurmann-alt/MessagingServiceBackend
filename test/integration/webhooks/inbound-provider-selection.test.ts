import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHmac } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import pino from 'pino';
import { sql } from 'drizzle-orm';
import twilio from 'twilio';
import { getDb, type DbHandle } from '../../../src/db/client.js';
import { runMigrations } from '../../../src/db/migrate.js';
import { OutboxRepo } from '../../../src/outbox/repo.js';
import { InboundEventsRepo } from '../../../src/db/inbound-events.repo.js';
import { TwilioWhatsAppProvider } from '../../../src/providers/whatsapp-twilio/provider.js';
import { WhatsAppCloudProvider } from '../../../src/providers/whatsapp/provider.js';
import { buildApp } from '../../../src/http/app.js';

// Both providers are fully configured in every test; only WHATSAPP_INBOUND_PROVIDER (deps.inboundProvider)
// differs. The non-selected inbound route must quiet-ack (200) after signature validation and write
// nothing, so the same physical message is never ingested by both Meta and Twilio.

const TWILIO_TOKEN = 'twilio-auth-token';
const META_SECRET = 'meta-app-secret';
const BASE = 'https://public.example.com';
const TWILIO_PATH = '/webhooks/twilio/whatsapp';
const TWILIO_STATUS_PATH = '/webhooks/twilio/whatsapp/status';
const META_PATH = '/webhooks/whatsapp';

let h: DbHandle;
let app: FastifyInstance;

async function build(inboundProvider: 'meta' | 'twilio'): Promise<void> {
  h = await getDb({ DATABASE_URL: 'memory://' });
  await runMigrations(h);
  app = buildApp({
    logger: pino({ level: 'silent' }),
    inboundProvider,
    twilioWhatsappProvider: new TwilioWhatsAppProvider({ authToken: TWILIO_TOKEN, defaultBrand: 'brand' }),
    publicBaseUrl: BASE,
    whatsappProvider: new WhatsAppCloudProvider({
      phoneNumberId: 'p',
      accessToken: 't',
      appSecret: META_SECRET,
      verifyToken: 'vt',
      defaultBrand: 'brand',
    }),
    db: h.db,
    inboundEventsRepo: new InboundEventsRepo(h.db),
    outboxRepo: new OutboxRepo(h.db),
  });
  await app.ready();
}

afterEach(async () => {
  await app.close();
  await h.close();
});

const rows = async (table: string) =>
  ((await h.db.execute(sql.raw(`select * from ${table}`))) as unknown as { rows: Record<string, unknown>[] }).rows;

// --- Twilio inbound helpers ---
const twilioMsg = (over: Record<string, string> = {}): Record<string, string> => ({
  MessageSid: 'SM0001',
  From: 'whatsapp:+916291764011',
  To: 'whatsapp:+17853775983',
  WaId: '916291764011',
  ProfileName: 'Guest',
  Body: 'hello',
  NumMedia: '0',
  ...over,
});
const twilioSign = (params: Record<string, string>, url: string) =>
  twilio.getExpectedTwilioSignature(TWILIO_TOKEN, url, params);
const postTwilioInbound = (params: Record<string, string>, signature?: string) =>
  app.inject({
    method: 'POST',
    url: TWILIO_PATH,
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      ...(signature !== undefined ? { 'x-twilio-signature': signature } : {}),
    },
    payload: new URLSearchParams(params).toString(),
  });

// --- Meta inbound helpers ---
const metaBody = {
  object: 'whatsapp_business_account',
  entry: [
    {
      id: 'e',
      changes: [
        {
          field: 'messages',
          value: { messages: [{ from: '15551234567', id: 'wamid.META1', timestamp: '1700000000', type: 'text', text: { body: 'hi' } }] },
        },
      ],
    },
  ],
};
const metaSign = (raw: string) => 'sha256=' + createHmac('sha256', META_SECRET).update(raw).digest('hex');
const postMetaInbound = (raw: string, signature: string) =>
  app.inject({
    method: 'POST',
    url: META_PATH,
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': signature },
    payload: raw,
  });

describe('inbound provider = twilio: Twilio ingests, Meta quiet-acks', () => {
  beforeEach(() => build('twilio'));

  it('Twilio (selected) processes a valid inbound: 200 + one event + one pipeline job', async () => {
    const p = twilioMsg();
    const r = await postTwilioInbound(p, twilioSign(p, `${BASE}${TWILIO_PATH}`));
    expect(r.statusCode).toBe(200);
    const ev = await rows('inbound_events');
    expect(ev).toHaveLength(1);
    expect(ev[0]!.event_key).toBe('msg:SM0001');
    const jobs = await rows('outbox');
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.type).toBe('process_inbound_whatsapp');
  });

  it('Meta (non-selected) quiet-acks a VALID request: 200 but zero events/messages/jobs', async () => {
    const raw = JSON.stringify(metaBody);
    const r = await postMetaInbound(raw, metaSign(raw));
    expect(r.statusCode).toBe(200);
    expect(await rows('inbound_events')).toHaveLength(0);
    expect(await rows('messages')).toHaveLength(0);
    expect(await rows('outbox')).toHaveLength(0);
  });

  it('Meta (non-selected) still rejects a bad signature with 401 (no security bypass)', async () => {
    const r = await postMetaInbound(JSON.stringify(metaBody), 'sha256=deadbeef');
    expect(r.statusCode).toBe(401);
    expect(await rows('inbound_events')).toHaveLength(0);
  });
});

describe('inbound provider = meta: Meta ingests, Twilio quiet-acks', () => {
  beforeEach(() => build('meta'));

  it('Meta (selected) processes a valid inbound: 200 + one event + one pipeline job', async () => {
    const raw = JSON.stringify(metaBody);
    const r = await postMetaInbound(raw, metaSign(raw));
    expect(r.statusCode).toBe(200);
    const ev = await rows('inbound_events');
    expect(ev).toHaveLength(1);
    expect(ev[0]!.event_key).toBe('msg:wamid.META1');
    expect(await rows('outbox')).toHaveLength(1);
  });

  it('Twilio (non-selected) quiet-acks a VALID request: 200 TwiML but zero events/messages/jobs', async () => {
    const p = twilioMsg();
    const r = await postTwilioInbound(p, twilioSign(p, `${BASE}${TWILIO_PATH}`));
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toContain('text/xml');
    expect(r.body).toContain('<Response>');
    expect(await rows('inbound_events')).toHaveLength(0);
    expect(await rows('messages')).toHaveLength(0);
    expect(await rows('outbox')).toHaveLength(0);
  });

  it('Twilio (non-selected) still rejects a bad/missing signature with 403 (no security bypass)', async () => {
    const p = twilioMsg();
    expect((await postTwilioInbound(p, 'not-a-valid-signature')).statusCode).toBe(403);
    expect((await postTwilioInbound(p)).statusCode).toBe(403);
    expect(await rows('inbound_events')).toHaveLength(0);
  });

  it('Twilio outbound STATUS callback still works when Meta is the selected inbound provider', async () => {
    // Status callbacks are independent of inbound-provider selection.
    const p = { MessageSid: 'SMoutbound1', MessageStatus: 'delivered', To: 'whatsapp:+916291764011', From: 'whatsapp:+17853775983' };
    const sig = twilio.getExpectedTwilioSignature(TWILIO_TOKEN, `${BASE}${TWILIO_STATUS_PATH}`, p);
    const r = await app.inject({
      method: 'POST',
      url: TWILIO_STATUS_PATH,
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': sig },
      payload: new URLSearchParams(p).toString(),
    });
    expect(r.statusCode).toBe(204);
    const ev = await rows('inbound_events');
    expect(ev).toHaveLength(1);
    expect(ev[0]!.event_key).toBe('status:SMoutbound1:delivered');
    const jobs = await rows('outbox');
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.type).toBe('handle_whatsapp_status');
  });
});
