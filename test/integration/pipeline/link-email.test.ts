import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { setup, inbound, CHAT } from './helpers.js';
import { AgentsRepo } from '../../../src/db/agents.repo.js';

const OWNER = { name: 'Latisha', email: 'latisha@hw.test' };
const OWNER_CHAT = '80008';

let s: Awaited<ReturnType<typeof setup>>;
let agents: AgentsRepo;

beforeAll(async () => {
  s = await setup();
  agents = new AgentsRepo(s.h.db);
});
beforeEach(async () => {
  await s.reset();
  await agents.upsertFromGb({ agentEmail: OWNER.email, telegramChatId: OWNER_CHAT, brands: ['HW'], active: true });
});
afterAll(async () => {
  await s.h.close();
});

describe('guest email linking (link-email)', () => {
  it('an unassigned guest who gives a known email is routed to their agent, who is notified', async () => {
    s.gb.setLinkEmailOwner('maya@example.org', OWNER);
    await s.outbox.enqueue({
      type: 'process_inbound_whatsapp',
      payload: { inboundEventId: 'e', message: inbound({ from: '+1 555 0300', providerMessageId: 'wamid.email', text: 'Hi, I enquired before as maya@example.org' }) },
      idempotencyKey: 'msg:wamid.email',
    });
    await s.drain(8);
    // ownership now resolved to the agent behind the email
    const convo = (await s.q(`select owner_email, assignment_state from conversations`))[0]!;
    expect(convo.owner_email).toBe(OWNER.email);
    expect(convo.assignment_state).toBe('assigned');
    // the owner's chat received a handover notice; it leaks no lead/trip detail
    const ownerNotice = s.telegram.sends.find((x) => String(x.chatId) === OWNER_CHAT);
    expect(ownerNotice).toBeDefined();
    expect(ownerNotice!.text).toMatch(/#conv:/);
    expect(ownerNotice!.text).not.toMatch(/trip|lead|booking|stage/i);
  });

  it('a message without an email triggers no link-email job', async () => {
    await s.outbox.enqueue({
      type: 'process_inbound_whatsapp',
      payload: { inboundEventId: 'e', message: inbound({ from: '+1 555 0400', providerMessageId: 'wamid.noemail', text: 'just a question' }) },
      idempotencyKey: 'msg:wamid.noemail',
    });
    await s.drain(6);
    expect(await s.q("select 1 from outbox where type = 'gb_link_email'")).toHaveLength(0);
    // unassigned guest falls back to the admin chat
    expect(s.telegram.sends.some((x) => String(x.chatId) === CHAT)).toBe(true);
  });
});
