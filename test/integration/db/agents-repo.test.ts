import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import pino from 'pino';
import { getDb, type DbHandle } from '../../../src/db/client.js';
import { runMigrations } from '../../../src/db/migrate.js';
import { AgentsRepo } from '../../../src/db/agents.repo.js';
import { syncAgentsFromGuidedBoost } from '../../../src/usecases/sync-agents.js';
import { FakeGuidedBoostClient } from '../../../src/guidedboost/fake-client.js';
import type { GbAgent } from '../../../src/guidedboost/client.js';

const logger = pino({ level: 'silent' });

const gbAgent = (over: Partial<GbAgent> = {}): GbAgent => ({
  agent_email: 'alice@hw.com',
  name: 'Alice',
  brands: ['hw'],
  app: 'telegram',
  chat_id: '201',
  enabled: true,
  ...over,
});

const gbWith = (agents: GbAgent[]) => new FakeGuidedBoostClient({ agents });

let h: DbHandle;
let repo: AgentsRepo;

/**
 * Mirrors the server boot bootstrap in src/server.ts: run the GB sync, then reclaim the configured
 * primary (David) ONLY when a successful pull did not list him (so an explicit enabled:false is kept).
 */
async function bootstrap(gb: Parameters<typeof syncAgentsFromGuidedBoost>[0]['gb'], primaryEmail = 'david@hw.com', primaryChat = '555') {
  const res = await syncAgentsFromGuidedBoost({ gb, agents: repo, logger });
  const absentFromRoster = res.ok && !res.seenEmails.includes(primaryEmail);
  await repo.ensureConfiguredAgent({ agentEmail: primaryEmail, telegramChatId: primaryChat, isAdmin: true, reactivate: absentFromRoster });
  return res;
}

beforeEach(async () => {
  h = await getDb({ DATABASE_URL: 'memory://' });
  await runMigrations(h);
  repo = new AgentsRepo(h.db, logger);
});
afterEach(async () => {
  await h.close();
});

describe('agent sync from Guided Boost', () => {
  it('upserts telegram agents and mirrors enabled -> active; skips non-telegram agents', async () => {
    const gb = gbWith([
      gbAgent({ agent_email: 'alice@hw.com', chat_id: '201', enabled: true }),
      gbAgent({ agent_email: 'bob@hw.com', chat_id: '202', enabled: false }),
      gbAgent({ agent_email: 'web@hw.com', app: 'web', chat_id: '', enabled: true }),
    ]);
    const res = await syncAgentsFromGuidedBoost({ gb, agents: repo, logger });
    expect(res.ok).toBe(true);
    expect(res.upserted).toBe(2); // the web agent is skipped

    const alice = await repo.findByEmail('alice@hw.com');
    const bob = await repo.findByEmail('bob@hw.com');
    expect(alice?.active).toBe(true);
    expect(alice?.telegramChatId).toBe('201');
    expect(bob?.active).toBe(false); // disabled, but present (not deleted)
    expect(await repo.findByEmail('web@hw.com')).toBeUndefined();
  });

  it('maps chat id to agent and updates it when the agent keeps the same email (identity change)', async () => {
    await syncAgentsFromGuidedBoost({ gb: gbWith([gbAgent({ chat_id: '201' })]), agents: repo, logger });
    expect((await repo.findByChatId('201'))?.agentEmail).toBe('alice@hw.com');

    // Same email, new chat id -> mapping moves.
    await syncAgentsFromGuidedBoost({ gb: gbWith([gbAgent({ chat_id: '999' })]), agents: repo, logger });
    expect((await repo.findByChatId('999'))?.agentEmail).toBe('alice@hw.com');
    expect(await repo.findByChatId('201')).toBeUndefined();
  });

  it('deactivates GB agents no longer in the roster (reconcile) but only after a complete sync', async () => {
    await syncAgentsFromGuidedBoost({
      gb: gbWith([gbAgent({ agent_email: 'alice@hw.com', chat_id: '201' }), gbAgent({ agent_email: 'bob@hw.com', chat_id: '202' })]),
      agents: repo,
      logger,
    });
    expect((await repo.findByEmail('bob@hw.com'))?.active).toBe(true);

    // Bob dropped from the roster -> deactivated, not deleted.
    const res = await syncAgentsFromGuidedBoost({ gb: gbWith([gbAgent({ agent_email: 'alice@hw.com', chat_id: '201' })]), agents: repo, logger });
    expect(res.deactivated).toBe(1);
    const bob = await repo.findByEmail('bob@hw.com');
    expect(bob).toBeDefined();
    expect(bob?.active).toBe(false);
  });

  it('never deactivates agents on a GB failure (registry left unchanged)', async () => {
    await syncAgentsFromGuidedBoost({ gb: gbWith([gbAgent({ chat_id: '201' })]), agents: repo, logger });
    const failingGb = { getAgentMessagingSettings: async () => { throw new Error('gb down'); } };
    const res = await syncAgentsFromGuidedBoost({ gb: failingGb, agents: repo, logger });
    expect(res.ok).toBe(false);
    expect(res.deactivated).toBe(0);
    expect((await repo.findByEmail('alice@hw.com'))?.active).toBe(true); // untouched
  });

  it('skips sync (no reconcile) when GB returns no agents array', async () => {
    await syncAgentsFromGuidedBoost({ gb: gbWith([gbAgent({ chat_id: '201' })]), agents: repo, logger });
    const noArrayGb = { getAgentMessagingSettings: async () => ({}) };
    const res = await syncAgentsFromGuidedBoost({ gb: noArrayGb, agents: repo, logger });
    expect(res.ok).toBe(false);
    expect(res.deactivated).toBe(0);
    expect((await repo.findByEmail('alice@hw.com'))?.active).toBe(true);
  });

  it('skips reconciliation on a valid but EMPTY roster (existing agents stay active)', async () => {
    await syncAgentsFromGuidedBoost({
      gb: gbWith([gbAgent({ agent_email: 'alice@hw.com', chat_id: '201' }), gbAgent({ agent_email: 'bob@hw.com', chat_id: '202' })]),
      agents: repo,
      logger,
    });

    // GB returns `agents: []` — a successful fetch that lists nobody. Must NOT deactivate anyone.
    const res = await syncAgentsFromGuidedBoost({ gb: gbWith([]), agents: repo, logger });
    expect(res.ok).toBe(true); // the pull succeeded...
    expect(res.deactivated).toBe(0); // ...but nothing was reconciled
    expect(res.seenEmails).toEqual([]);
    expect((await repo.findByEmail('alice@hw.com'))?.active).toBe(true);
    expect((await repo.findByEmail('bob@hw.com'))?.active).toBe(true);
  });

  it('never deactivates a config-sourced (David) agent during reconciliation', async () => {
    await repo.ensureConfiguredAgent({ agentEmail: 'david@hw.com', telegramChatId: '555', isAdmin: true });
    // A full GB sync that does NOT include David must leave his row active.
    await syncAgentsFromGuidedBoost({ gb: gbWith([gbAgent({ agent_email: 'alice@hw.com', chat_id: '201' })]), agents: repo, logger });
    const david = await repo.findByEmail('david@hw.com');
    expect(david?.active).toBe(true);
    expect(david?.isAdmin).toBe(true);
    expect(david?.source).toBe('config');
  });
});

describe('telegram chat-id collisions (no auto-transfer)', () => {
  it('preserves the existing mapping and counts a conflict when two agents claim the same chat id', async () => {
    const res = await syncAgentsFromGuidedBoost({
      gb: gbWith([
        gbAgent({ agent_email: 'alice@hw.com', chat_id: '201' }),
        gbAgent({ agent_email: 'bob@hw.com', chat_id: '201' }), // same chat id as alice
      ]),
      agents: repo,
      logger,
    });
    expect(res.conflicts).toBe(1);
    // Alice keeps the chat id; Bob exists but WITHOUT the contested chat id (no steal).
    expect((await repo.findByChatId('201'))?.agentEmail).toBe('alice@hw.com');
    const bob = await repo.findByEmail('bob@hw.com');
    expect(bob).toBeDefined();
    expect(bob?.telegramChatId).toBeNull();
  });

  it('collapses duplicate emails in the roster into a single row', async () => {
    await syncAgentsFromGuidedBoost({
      gb: gbWith([
        gbAgent({ agent_email: 'alice@hw.com', chat_id: '201', name: 'Alice' }),
        gbAgent({ agent_email: 'alice@hw.com', chat_id: '201', name: 'Alice 2' }),
      ]),
      agents: repo,
      logger,
    });
    const all = (await repo.list()).filter((a) => a.agentEmail === 'alice@hw.com');
    expect(all).toHaveLength(1);
  });
});

describe('David backfill (ensureConfiguredAgent)', () => {
  it('creates an active admin config agent when none exists', async () => {
    await repo.ensureConfiguredAgent({ agentEmail: 'david@hw.com', telegramChatId: '555', isAdmin: true });
    const david = await repo.findByEmail('david@hw.com');
    expect(david?.active).toBe(true);
    expect(david?.isAdmin).toBe(true);
    expect(david?.telegramChatId).toBe('555');
    expect(david?.source).toBe('config');
  });

  it('does not steal a chat id already held by another agent', async () => {
    await syncAgentsFromGuidedBoost({ gb: gbWith([gbAgent({ agent_email: 'alice@hw.com', chat_id: '555' })]), agents: repo, logger });
    await repo.ensureConfiguredAgent({ agentEmail: 'david@hw.com', telegramChatId: '555', isAdmin: true });
    expect((await repo.findByChatId('555'))?.agentEmail).toBe('alice@hw.com');
    expect((await repo.findByEmail('david@hw.com'))?.telegramChatId).toBeNull();
  });
});

describe('configured primary-agent protection (server boot order)', () => {
  const david = (over: Partial<GbAgent> = {}): GbAgent =>
    gbAgent({ agent_email: 'david@hw.com', name: 'David', chat_id: '555', ...over });

  it('keeps David recoverable after a successful sync that no longer lists him', async () => {
    // Boot 1: GB lists David (enabled) alongside Alice -> David is gb-sourced and active.
    await bootstrap(gbWith([david(), gbAgent({ agent_email: 'alice@hw.com', chat_id: '201' })]));
    let d = await repo.findByEmail('david@hw.com');
    expect(d?.active).toBe(true);
    expect(d?.source).toBe('gb'); // present in the roster -> owned by GB

    // Boot 2: GB drops David (only Alice remains). Reconcile deactivates his gb row, then the
    // configured-agent reclaim restores him and re-stamps source='config' so future reconciles skip him.
    const res = await bootstrap(gbWith([gbAgent({ agent_email: 'alice@hw.com', chat_id: '201' })]));
    expect(res.seenEmails).not.toContain('david@hw.com');
    d = await repo.findByEmail('david@hw.com');
    expect(d?.active).toBe(true); // recoverable
    expect(d?.source).toBe('config'); // reclaimed by the configured identity

    // Boot 3: still absent -> he must stay active and NOT be counted as deactivated (source=config).
    const res3 = await bootstrap(gbWith([gbAgent({ agent_email: 'alice@hw.com', chat_id: '201' })]));
    expect(res3.deactivated).toBe(0);
    expect((await repo.findByEmail('david@hw.com'))?.active).toBe(true);
  });

  it('respects an explicit GB enabled:false for David (backfill does not force him active)', async () => {
    const res = await bootstrap(gbWith([david({ enabled: false })]));
    expect(res.seenEmails).toContain('david@hw.com'); // present in the roster, just disabled
    const d = await repo.findByEmail('david@hw.com');
    expect(d?.active).toBe(false); // GB disabled him; the reclaim did NOT override it
    expect(d?.source).toBe('gb');
    expect(d?.isAdmin).toBe(true); // admin flag is still applied (non-destructive)
  });

  it('creates David active on first boot even when the GB roster is empty', async () => {
    const res = await bootstrap(gbWith([]));
    expect(res.ok).toBe(true);
    const d = await repo.findByEmail('david@hw.com');
    expect(d?.active).toBe(true);
    expect(d?.source).toBe('config');
  });
});
