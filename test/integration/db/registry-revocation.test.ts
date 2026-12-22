import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { sql } from 'drizzle-orm';
import pino from 'pino';
import type { FastifyInstance } from 'fastify';
import { getDb, type DbHandle } from '../../../src/db/client.js';
import { runMigrations } from '../../../src/db/migrate.js';
import { AgentsRepo } from '../../../src/db/agents.repo.js';
import { refreshAgentRegistry } from '../../../src/usecases/refresh-registry.js';
import type { AgentSettings, GbAgent } from '../../../src/guidedboost/client.js';
import { buildApp } from '../../../src/http/app.js';
import { OutboxRepo } from '../../../src/outbox/repo.js';
import { ConversationsRepo } from '../../../src/db/conversations.repo.js';
import { TelegramRelaysRepo } from '../../../src/db/telegram-relays.repo.js';
import { TelegramProvider } from '../../../src/providers/telegram/provider.js';
import { FakeGuidedBoostClient } from '../../../src/guidedboost/fake-client.js';

let h: DbHandle;
let agents: AgentsRepo;
beforeAll(async () => {
  h = await getDb({ DATABASE_URL: 'memory://' });
  await runMigrations(h);
});
beforeEach(async () => {
  await h.db.execute(sql`delete from agents`);
  agents = new AgentsRepo(h.db);
});
afterAll(async () => { await h.close(); });

const agent = (email: string, chat: string, enabled = true): GbAgent =>
  ({ agent_email: email, name: email.split('@')[0]!, brands: ['HW'], app: 'telegram', chat_id: chat, enabled });

/** A GB whose roster can change between refreshes (or fail). */
function roster(initial: GbAgent[]) {
  let list: GbAgent[] | 'down' = initial;
  return {
    set(l: GbAgent[] | 'down') { list = l; },
    gb: {
      getAgentMessagingSettings: async (): Promise<AgentSettings> => {
        if (list === 'down') throw new Error('GB unavailable');
        return { agents: list };
      },
    },
  };
}

const refresh = (gb: { getAgentMessagingSettings: () => Promise<AgentSettings> }, over: Partial<Parameters<typeof refreshAgentRegistry>[0]> = {}) =>
  refreshAgentRegistry({ gb, agents, configuredPrimaryEmail: 'david@hw.test', primaryChatId: '555', adminEmails: [], ...over });

describe('H6: roster revocation without a restart', () => {
  it('an agent disabled in Guided Boost is deactivated by the next refresh', async () => {
    const r = roster([agent('sue@hw.test', '700'), agent('david@hw.test', '555')]);
    await refresh(r.gb);
    expect((await agents.findByChatId('700'))?.active).toBe(true);
    r.set([agent('sue@hw.test', '700', false), agent('david@hw.test', '555')]);
    await refresh(r.gb);
    expect((await agents.findByChatId('700'))?.active).toBe(false);
  });

  it('an agent removed from the roster is deactivated; a failed pull never deactivates anyone', async () => {
    const r = roster([agent('sue@hw.test', '700'), agent('david@hw.test', '555')]);
    await refresh(r.gb);
    r.set('down');
    await refresh(r.gb); // GB unreachable: registry left untouched
    expect((await agents.findByChatId('700'))?.active).toBe(true);
    r.set([agent('david@hw.test', '555')]); // Sue removed
    await refresh(r.gb);
    expect((await agents.findByChatId('700'))?.active).toBe(false);
  });

  it('the primary agent stays active and admin even when the roster omits them', async () => {
    const r = roster([agent('sue@hw.test', '700')]);
    await refresh(r.gb);
    const david = await agents.findByEmail('david@hw.test');
    expect(david?.active).toBe(true);
    expect(david?.isAdmin).toBe(true);
  });
});

describe('H6: admin rights are an exact set', () => {
  it('removing an email from ADMIN_AGENT_EMAILS revokes admin on the next refresh; the primary is kept', async () => {
    const r = roster([agent('sue@hw.test', '700'), agent('david@hw.test', '555')]);
    await refresh(r.gb, { adminEmails: ['sue@hw.test'] });
    expect((await agents.findByEmail('sue@hw.test'))?.isAdmin).toBe(true);
    const res = await refresh(r.gb, { adminEmails: [] }); // Sue removed from the admin list
    expect(res.revokedAdmins).toEqual(['sue@hw.test']);
    expect((await agents.findByEmail('sue@hw.test'))?.isAdmin).toBe(false);
    expect((await agents.findByEmail('david@hw.test'))?.isAdmin).toBe(true); // primary preserved
  });

  it('review fix: config casing ("Sue@HW.test") grants — and never revokes — the real admin sue@hw.test', async () => {
    const r = roster([agent('sue@hw.test', '700'), agent('david@hw.test', '555')]);
    await refresh(r.gb, { adminEmails: ['Sue@HW.test'] });
    expect((await agents.findByEmail('sue@hw.test'))?.isAdmin).toBe(true);
    const res = await refresh(r.gb, { adminEmails: [' SUE@hw.TEST '] });
    expect(res.revokedAdmins).toEqual([]);
    expect((await agents.findByEmail('sue@hw.test'))?.isAdmin).toBe(true);
  });

  it('when the primary admin is unknown (GB down, no configured email) nothing is revoked — never left adminless', async () => {
    const r = roster([agent('sue@hw.test', '700'), agent('david@hw.test', '555')]);
    await refresh(r.gb, { adminEmails: ['sue@hw.test'] });
    r.set('down');
    const res = await refresh(r.gb, { configuredPrimaryEmail: undefined, discoverPrimaryEmail: async () => undefined, adminEmails: [] });
    expect(res.revokedAdmins).toEqual([]);
    expect((await agents.findByEmail('sue@hw.test'))?.isAdmin).toBe(true);
    expect((await agents.findByEmail('david@hw.test'))?.isAdmin).toBe(true);
  });

  it('end-to-end: after revocation the removed admin is refused the admin views through the webhook', async () => {
    const r = roster([agent('sue@hw.test', '700'), agent('david@hw.test', '555')]);
    await refresh(r.gb, { adminEmails: ['sue@hw.test'] });
    const sent: { chatId: number | string; text: string }[] = [];
    const provider = new TelegramProvider({ botToken: 'bt', webhookSecret: 'sec' });
    provider.send = async (chatId, text) => { sent.push({ chatId, text }); return { messageId: sent.length }; };
    const app: FastifyInstance = buildApp({
      logger: pino({ level: 'silent' }), db: h.db, outboxRepo: new OutboxRepo(h.db), telegramProvider: provider,
      conversationsRepo: new ConversationsRepo(h.db), telegramRelaysRepo: new TelegramRelaysRepo(h.db),
      agentsRepo: agents, gb: new FakeGuidedBoostClient(), agentChatId: '555', replyChatIds: ['555'],
    });
    await app.ready();
    const ask = () => app.inject({
      method: 'POST', url: '/webhooks/telegram',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'sec' },
      payload: JSON.stringify({ update_id: 1, message: { message_id: 1, chat: { id: 700 }, date: 1, text: '/unassigned' } }),
    });
    await ask();
    expect(sent.at(-1)!.text).not.toMatch(/admins only/);
    await refresh(r.gb, { adminEmails: [] }); // revoke
    await ask();
    expect(sent.at(-1)!.text).toMatch(/admins only/);
    await app.close();
  });
});
