import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Writable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import pino from 'pino';
import { sql } from 'drizzle-orm';
import { getDb, type DbHandle } from '../../../src/db/client.js';
import { runMigrations } from '../../../src/db/migrate.js';
import { AgentsRepo } from '../../../src/db/agents.repo.js';
import { ConversationsRepo } from '../../../src/db/conversations.repo.js';
import { OutboxRepo } from '../../../src/outbox/repo.js';
import { buildApp } from '../../../src/http/app.js';
import { createLogger } from '../../../src/logging/logger.js';
import { WhatsAppCloudProvider } from '../../../src/providers/whatsapp/provider.js';
import { InboundEventsRepo } from '../../../src/db/inbound-events.repo.js';

const KEY = 'admin-secret-key';
let h: DbHandle;
let app: FastifyInstance | undefined;
beforeEach(async () => {
  h = await getDb({ DATABASE_URL: 'memory://' });
  await runMigrations(h);
});
afterEach(async () => {
  if (app) await app.close();
  app = undefined;
  await h.close();
});

async function adminApp(outbox: OutboxRepo) {
  app = buildApp({
    logger: pino({ level: 'silent' }), db: h.db, outboxRepo: outbox,
    agentsRepo: new AgentsRepo(h.db), conversationsRepo: new ConversationsRepo(h.db), adminApiKey: KEY,
    workerHealth: () => [{ lane: 'delivery', running: true, healthy: true, lastProgressAt: new Date().toISOString(), staleAfterMs: 80_000 }],
  });
  await app.ready();
  return app;
}

describe('M8: GET /admin/outbox', () => {
  it('requires the admin key', async () => {
    const a = await adminApp(new OutboxRepo(h.db));
    expect((await a.inject({ method: 'GET', url: '/admin/outbox' })).statusCode).toBe(401);
  });

  it('reports pending/dead counts, oldest pending age, stale claims, worker heartbeat — never payloads or phones', async () => {
    const outbox = new OutboxRepo(h.db, 120_000);
    const a = await adminApp(outbox);
    // A pending job whose payload holds guest data, created 10 minutes ago.
    const p = await outbox.enqueue({ type: 'relay_to_telegram', payload: { phone: '+15550001234', text: 'my passport is X123' } });
    await h.db.execute(sql`update outbox set created_at = now() - interval '10 minutes' where id = ${p.id}`);
    // A dead job whose error text echoes a guest number, and one echoing a guest email.
    const d = await outbox.enqueue({ type: 'wa_send_outbound', payload: { phone: '+15550001234' } });
    await outbox.markDead(d.id, 'WhatsApp send failed: 400 recipient +1 555 000 1234 invalid');
    const e = await outbox.enqueue({ type: 'gb_link_email', payload: {} });
    await outbox.markDead(e.id, 'Guided Boost POST /api/messaging/link-email failed: 500 for maya.lind@example.org');
    // A job stuck in_progress past the visibility timeout.
    const s = await outbox.enqueue({ type: 'gb_identify', payload: {} });
    await h.db.execute(sql`update outbox set state = 'in_progress', claimed_at = now() - interval '5 minutes' where id = ${s.id}`);

    const r = await a.inject({ method: 'GET', url: '/admin/outbox', headers: { 'x-admin-key': KEY } });
    expect(r.statusCode).toBe(200);
    const body = r.json() as Record<string, any>;
    expect(body.deadByType).toEqual(expect.arrayContaining([{ type: 'wa_send_outbound', count: 1 }, { type: 'gb_link_email', count: 1 }]));
    expect(body.counts).toEqual(expect.arrayContaining([{ type: 'relay_to_telegram', state: 'pending', count: 1 }]));
    expect(body.oldestPendingAgeMs).toBeGreaterThanOrEqual(9 * 60_000);
    expect(body.staleInProgress.map((x: { id: string }) => x.id)).toEqual([s.id]);
    expect(body.workers[0]).toMatchObject({ lane: 'delivery', healthy: true });
    const raw = r.body;
    expect(raw).not.toContain('passport'); // payloads never exposed
    expect(raw).not.toMatch(/5550001234|555 000 1234/); // guest numbers scrubbed from errors too
    expect(raw).not.toContain('maya.lind'); // R4: guest email local part scrubbed
    const errs = body.recentFailures.map((f: { lastError: string }) => f.lastError).join('\n');
    expect(errs).toContain('[redacted]');
    expect(errs).toContain('[email]@example.org'); // domain kept for diagnosis
    expect(errs).toContain('/api/messaging/link-email failed: 500'); // useful context preserved
  });
});

describe('L2: request logs never carry the query string', () => {
  it("Meta's verification GET does not write hub.verify_token to the logs", async () => {
    const lines: string[] = [];
    const stream = new Writable({ write(c, _e, cb) { lines.push(String(c)); cb(); } });
    app = buildApp({
      logger: createLogger('info', stream),
      db: h.db,
      outboxRepo: new OutboxRepo(h.db),
      inboundEventsRepo: new InboundEventsRepo(h.db),
      whatsappProvider: new WhatsAppCloudProvider({ phoneNumberId: 'p', accessToken: 't', appSecret: 's', verifyToken: 'SECRET123', defaultBrand: 'b' }),
    });
    await app.ready();
    const r = await app.inject({ method: 'GET', url: '/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=SECRET123&hub.challenge=42' });
    expect(r.statusCode).toBe(200); // verification itself still works
    expect(lines.length).toBeGreaterThan(0); // requests are still logged ...
    expect(lines.some((l) => l.includes('"/webhooks/whatsapp"'))).toBe(true); // ... with the path
    expect(lines.join('\n')).not.toContain('SECRET123'); // ... but never the token
  });
});
