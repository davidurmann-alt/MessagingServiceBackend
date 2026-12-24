import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { getDb, type DbHandle } from '../../../src/db/client.js';
import { runMigrations } from '../../../src/db/migrate.js';
import { ConversationsRepo } from '../../../src/db/conversations.repo.js';
import { MessagesRepo } from '../../../src/db/messages.repo.js';
import { TelegramRelaysRepo } from '../../../src/db/telegram-relays.repo.js';

let h: DbHandle;
beforeAll(async () => { h = await getDb({ DATABASE_URL: 'memory://' }); await runMigrations(h); });
afterAll(async () => { await h.close(); });

describe('repo support for the completed messaging requirements (real Postgres via PGlite)', () => {
  it('applyIdentify writes GB refs and routing together: a reader never sees one without the other', async () => {
    const repo = new ConversationsRepo(h.db);
    const c = await repo.upsertByPerson('HW', '+15550001', new Date());
    await repo.applyIdentify(
      c.id,
      { gbPersonId: 'p1', gbConversationId: 'g1:HW', latestGbLeadId: 'l1' },
      { ownerEmail: null, ownerName: null, assignmentState: 'unassigned', routingTo: 'brand_agents', routingRecipients: [{ agentEmail: 'sue@hw.test', name: 'Sue' }] },
    );
    const row = await repo.getById(c.id);
    expect(row).toMatchObject({ gbConversationId: 'g1:HW', latestGbLeadId: 'l1', routingTo: 'brand_agents', routingRecipients: [{ agentEmail: 'sue@hw.test', name: 'Sue' }] });
  });

  it('latestAgentReplyAt: the newest outbound that went out, ignoring failed (blocked) replies', async () => {
    const conv = new ConversationsRepo(h.db);
    const msgs = new MessagesRepo(h.db);
    const c = await conv.upsertByPerson('HW', '+15550002', new Date());
    expect(await msgs.latestAgentReplyAt(c.id)).toBeNull();
    const ok = await msgs.insertOutboundIfNew({ conversationId: c.id, text: 'hi', outboundKey: 'k1', status: 'pending' });
    await msgs.updateOutbound(ok.id, { status: 'sent' });
    const failed = await msgs.insertOutboundIfNew({ conversationId: c.id, text: 'late', outboundKey: 'k2', status: 'pending' });
    await msgs.updateOutbound(failed.id, { status: 'failed', failureReason: 'window_expired_no_template' });
    const at = await msgs.latestAgentReplyAt(c.id);
    expect(at?.getTime()).toBe(new Date((await msgs.getById(ok.id))!.createdAt).getTime());
  });

  it('chatsWithCard: distinct chats holding a card for the conversation (not pending prompts)', async () => {
    const conv = new ConversationsRepo(h.db);
    const relays = new TelegramRelaysRepo(h.db);
    const c = await conv.upsertByPerson('HW', '+15550003', new Date());
    await relays.insert({ telegramChatId: '7001', telegramMessageId: '1', conversationId: c.id, kind: 'relay' });
    await relays.insert({ telegramChatId: '7001', telegramMessageId: '2', conversationId: c.id, kind: 'relay' });
    await relays.insert({ telegramChatId: '7002', telegramMessageId: '3', conversationId: c.id, kind: 'relay' });
    await relays.insertPendingRelease({ telegramChatId: '7009', telegramMessageId: '4', conversationId: c.id, note: 'n', agents: [] });
    expect((await relays.chatsWithCard(c.id)).sort()).toEqual(['7001', '7002']);
  });
});
