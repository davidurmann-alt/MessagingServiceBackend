import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import pino from 'pino';
import { getDb, type DbHandle } from '../../../src/db/client.js';
import { runMigrations } from '../../../src/db/migrate.js';
import { AgentsRepo } from '../../../src/db/agents.repo.js';
import { ConversationsRepo } from '../../../src/db/conversations.repo.js';
import { buildApp } from '../../../src/http/app.js';

const KEY = 'admin-secret-key';
let h: DbHandle;

async function buildWithAdmin(opts: { adminApiKey?: string } = { adminApiKey: KEY }): Promise<FastifyInstance> {
  const app = buildApp({
    logger: pino({ level: 'silent' }),
    db: h.db,
    agentsRepo: new AgentsRepo(h.db),
    conversationsRepo: new ConversationsRepo(h.db),
    ...(opts.adminApiKey ? { adminApiKey: opts.adminApiKey } : {}),
  });
  await app.ready();
  return app;
}

let app: FastifyInstance;

beforeEach(async () => {
  h = await getDb({ DATABASE_URL: 'memory://' });
  await runMigrations(h);
});
afterEach(async () => {
  if (app) await app.close();
  await h.close();
});

describe('read-only admin API', () => {
  it('returns 401 for a missing or wrong admin key, 200 for the correct one', async () => {
    app = await buildWithAdmin();
    await new AgentsRepo(h.db).ensureConfiguredAgent({ agentEmail: 'david@hw.com', telegramChatId: '555', isAdmin: true });

    expect((await app.inject({ method: 'GET', url: '/admin/agents' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/admin/agents', headers: { 'x-admin-key': 'wrong' } })).statusCode).toBe(401);

    const ok = await app.inject({ method: 'GET', url: '/admin/agents', headers: { 'x-admin-key': KEY } });
    expect(ok.statusCode).toBe(200);
    const body = ok.json() as { agents: { agentEmail: string; isAdmin: boolean; workload: unknown }[] };
    expect(body.agents).toHaveLength(1);
    expect(body.agents[0]!.agentEmail).toBe('david@hw.com');
    expect(body.agents[0]!.isAdmin).toBe(true);
    // Workload is null until assignment exists (M2) — never a misleading zero.
    expect(body.agents[0]!.workload).toBeNull();
  });

  it('does not mount the admin API when ADMIN_API_KEY is unset (routes 404)', async () => {
    app = await buildWithAdmin({ adminApiKey: undefined });
    expect((await app.inject({ method: 'GET', url: '/admin/agents', headers: { 'x-admin-key': KEY } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/admin/conversations', headers: { 'x-admin-key': KEY } })).statusCode).toBe(404);
  });

  it('includes inactive agents in the agent listing', async () => {
    app = await buildWithAdmin();
    const repo = new AgentsRepo(h.db);
    await repo.ensureConfiguredAgent({ agentEmail: 'david@hw.com', telegramChatId: '555', isAdmin: true });
    // A GB-disabled agent: active=false, but admins must still see it (deactivated, never hidden).
    await repo.upsertFromGb({ agentEmail: 'bob@hw.com', displayName: 'Bob', telegramChatId: '202', brands: ['hw'], active: false });

    const r = await app.inject({ method: 'GET', url: '/admin/agents', headers: { 'x-admin-key': KEY } });
    expect(r.statusCode).toBe(200);
    const body = r.json() as { agents: { agentEmail: string; active: boolean }[] };
    const bob = body.agents.find((a) => a.agentEmail === 'bob@hw.com');
    expect(bob).toBeDefined();
    expect(bob!.active).toBe(false);
    expect(body.agents.find((a) => a.agentEmail === 'david@hw.com')?.active).toBe(true);
  });

  it('masks guest phone numbers in the conversations list (PII-safe)', async () => {
    app = await buildWithAdmin();
    await new ConversationsRepo(h.db).upsertByPerson('Himalayan Wonders', '+91 62917 64011', new Date());

    const r = await app.inject({ method: 'GET', url: '/admin/conversations', headers: { 'x-admin-key': KEY } });
    expect(r.statusCode).toBe(200);
    const body = r.json() as { conversations: { phoneMasked: string; assignmentState: string }[] };
    expect(body.conversations).toHaveLength(1);
    const masked = body.conversations[0]!.phoneMasked;
    expect(masked).toMatch(/^\*+4011$/); // last 4 digits only
    expect(masked).not.toContain('6291'); // full number never exposed
    // Not identified by Guided Boost yet: ownership is unknown, reported as null (not a fake 'unassigned').
    expect(body.conversations[0]!.assignmentState).toBeNull();
  });

  it('L1: reports the real owner and assignment state recorded from Guided Boost', async () => {
    app = await buildWithAdmin();
    const repo = new ConversationsRepo(h.db);
    const c = await repo.upsertByPerson('Himalayan Wonders', '+15550009999', new Date());
    await repo.setRouting(c.id, {
      ownerEmail: 'sue@hw.test', ownerName: 'Sue', assignmentState: 'assigned', routingTo: 'owner',
      routingRecipients: [{ agentEmail: 'sue@hw.test', name: 'Sue' }],
    });
    const r = await app.inject({ method: 'GET', url: '/admin/conversations', headers: { 'x-admin-key': KEY } });
    const row = (r.json() as { conversations: Record<string, unknown>[] }).conversations.find((x) => x.id === c.id)!;
    expect(row).toMatchObject({ assignmentState: 'assigned', assignedAgentEmail: 'sue@hw.test', assignedAgentName: 'Sue' });
  });
});
