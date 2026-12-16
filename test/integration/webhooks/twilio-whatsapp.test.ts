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

const TWILIO_TOKEN = 'twilio-auth-token';
const META_SECRET = 'meta-app-secret';
const BASE = 'https://public.example.com';
const PATH = '/webhooks/twilio/whatsapp';
const URL = `${BASE}${PATH}`;

let h: DbHandle;
let app: FastifyInstance;

beforeEach(async () => {
  h = await getDb({ DATABASE_URL: 'memory://' });
  await runMigrations(h);
  app = buildApp({
    logger: pino({ level: 'silent' }),
    // Twilio is the selected inbound provider here; the Meta route is present but quiet-acks.
    inboundProvider: 'twilio',
    twilioWhatsappProvider: new TwilioWhatsAppProvider({ authToken: TWILIO_TOKEN, defaultBrand: 'brand' }),
    publicBaseUrl: BASE,
    // Meta provider present too, to prove the Meta endpoint still validates but does not ingest.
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
});
afterEach(async () => {
  await app.close();
  await h.close();
});

const rows = async (table: string) =>
  ((await h.db.execute(sql.raw(`select * from ${table}`))) as unknown as { rows: Record<string, unknown>[] }).rows;

const textMsg = (over: Record<string, string> = {}): Record<string, string> => ({
  MessageSid: 'SM0001',
  From: 'whatsapp:+916291764011',
  To: 'whatsapp:+17853775983',
  WaId: '916291764011',
  ProfileName: 'Guest',
  Body: 'hello',
  NumMedia: '0',
  ...over,
});

const sign = (params: Record<string, string>, url = URL) =>
  twilio.getExpectedTwilioSignature(TWILIO_TOKEN, url, params);

const postTwilio = (
  params: Record<string, string>,
  opts: { signature?: string; headers?: Record<string, string> } = {},
) =>
  app.inject({
    method: 'POST',
    url: PATH,
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      ...(opts.signature !== undefined ? { 'x-twilio-signature': opts.signature } : {}),
      ...opts.headers,
    },
    payload: new URLSearchParams(params).toString(),
  });

describe('POST /webhooks/twilio/whatsapp', () => {
  it('accepts a valid signature, persists one inbound row and enqueues one pipeline job', async () => {
    const p = textMsg();
    const r = await postTwilio(p, { signature: sign(p) });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toContain('text/xml');
    expect(r.body).toContain('<Response>');

    const ev = await rows('inbound_events');
    expect(ev).toHaveLength(1);
    expect(ev[0]!.event_key).toBe('msg:SM0001');
    expect(ev[0]!.provider).toBe('whatsapp');
    expect(ev[0]!.kind).toBe('message');
    expect((ev[0]!.payload as { from: string }).from).toBe('916291764011');

    const jobs = await rows('outbox');
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.type).toBe('process_inbound_whatsapp');
    // Handoff into the existing pipeline: same job shape the Meta route enqueues.
    const payload = jobs[0]!.payload as { message: { providerMessageId: string; from: string } };
    expect(payload.message.providerMessageId).toBe('SM0001');
    expect(payload.message.from).toBe('916291764011');
  });

  it('rejects an invalid signature (403) and persists nothing', async () => {
    const p = textMsg();
    const r = await postTwilio(p, { signature: 'not-a-valid-signature' });
    expect(r.statusCode).toBe(403);
    expect(await rows('inbound_events')).toHaveLength(0);
    expect(await rows('outbox')).toHaveLength(0);
  });

  it('rejects a missing signature (403) and persists nothing', async () => {
    const p = textMsg();
    const r = await postTwilio(p);
    expect(r.statusCode).toBe(403);
    expect(await rows('inbound_events')).toHaveLength(0);
  });

  it('parses the form-encoded payload and normalizes a media message (caption on media, url captured)', async () => {
    const p = textMsg({
      MessageSid: 'MM0002',
      Body: 'look',
      NumMedia: '1',
      MediaContentType0: 'image/jpeg',
      MediaUrl0: 'https://api.twilio.com/2010-04-01/Accounts/AC/Messages/MM0002/Media/ME1',
    });
    const r = await postTwilio(p, { signature: sign(p) });
    expect(r.statusCode).toBe(200);
    const ev = await rows('inbound_events');
    const msg = ev[0]!.payload as { text?: string; media?: { type: string; url: string; caption: string } };
    expect(msg.text).toBeUndefined();
    expect(msg.media).toEqual({
      type: 'image',
      url: 'https://api.twilio.com/2010-04-01/Accounts/AC/Messages/MM0002/Media/ME1',
      mimeType: 'image/jpeg',
      caption: 'look',
    });
    expect(await rows('outbox')).toHaveLength(1);
  });

  it('is idempotent across Twilio retries with the same MessageSid (no duplicate rows or jobs)', async () => {
    const p = textMsg();
    const sig = sign(p);
    expect((await postTwilio(p, { signature: sig })).statusCode).toBe(200);
    expect((await postTwilio(p, { signature: sig })).statusCode).toBe(200);
    expect(await rows('inbound_events')).toHaveLength(1);
    expect(await rows('outbox')).toHaveLength(1);
  });

  it('validates against the configured public URL, not untrusted proxy headers', async () => {
    const p = textMsg();
    // Signed with the real public URL; inject with hostile Host / X-Forwarded-* headers.
    const r = await postTwilio(p, {
      signature: sign(p),
      headers: { host: 'internal:3000', 'x-forwarded-host': 'evil.example.com', 'x-forwarded-proto': 'http' },
    });
    expect(r.statusCode).toBe(200);
    expect(await rows('inbound_events')).toHaveLength(1);
  });

  it('rejects a signature computed from a forged host URL (forwarded headers are not trusted)', async () => {
    const p = textMsg();
    const forgedSig = sign(p, 'https://evil.example.com/webhooks/twilio/whatsapp');
    const r = await postTwilio(p, { signature: forgedSig, headers: { host: 'evil.example.com' } });
    expect(r.statusCode).toBe(403);
    expect(await rows('inbound_events')).toHaveLength(0);
  });

  it('acks an unprocessable but signed callback (no MessageSid): persists a raw audit row, no job', async () => {
    const p: Record<string, string> = { From: 'whatsapp:+916291764011', Body: 'x', NumMedia: '0' };
    const r = await postTwilio(p, { signature: sign(p) });
    expect(r.statusCode).toBe(200);
    expect(r.body).toContain('<Response>');
    const ev = await rows('inbound_events');
    expect(ev).toHaveLength(1);
    expect(String(ev[0]!.event_key)).toMatch(/^rawpost:twilio:[0-9a-f]{64}$/);
    expect(ev[0]!.kind).toBe('unparsed');
    expect(ev[0]!.state).toBe('failed');
    expect(await rows('outbox')).toHaveLength(0);
  });
});

describe('Meta /webhooks/whatsapp quiet-ack while Twilio is the selected inbound provider', () => {
  const metaSign = (raw: string) => 'sha256=' + createHmac('sha256', META_SECRET).update(raw).digest('hex');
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

  it('validates the Meta HMAC then quiet-acks (200) WITHOUT ingesting — no event, message, or job', async () => {
    const raw = JSON.stringify(metaBody);
    const r = await app.inject({
      method: 'POST',
      url: '/webhooks/whatsapp',
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': metaSign(raw) },
      payload: raw,
    });
    expect(r.statusCode).toBe(200);
    // The non-selected provider must not duplicate the message: zero writes anywhere.
    expect(await rows('inbound_events')).toHaveLength(0);
    expect(await rows('messages')).toHaveLength(0);
    expect(await rows('outbox')).toHaveLength(0);
  });

  it('still rejects a bad Meta signature with 401 (quiet-ack never bypasses signature validation)', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/webhooks/whatsapp',
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=deadbeef' },
      payload: JSON.stringify(metaBody),
    });
    expect(r.statusCode).toBe(401);
    expect(await rows('inbound_events')).toHaveLength(0);
  });
});
