import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { setup, inbound, CHAT } from './helpers.js';
import { AgentsRepo } from '../../../src/db/agents.repo.js';

const OWNER_EMAIL = 'maya-agent@hw.test';
const OWNER_CHAT = '70007'; // distinct from the admin fallback (CHAT)

let s: Awaited<ReturnType<typeof setup>>;
let agents: AgentsRepo;

beforeAll(async () => {
  s = await setup(); // relayChatIds unset => admin fallback is [CHAT]
  agents = new AgentsRepo(s.h.db);
});
beforeEach(async () => {
  await s.reset();
  // A registered, active agent whose GB email maps to a private chat.
  await agents.upsertFromGb({ agentEmail: OWNER_EMAIL, telegramChatId: OWNER_CHAT, brands: ['HW'], active: true });
});
afterAll(async () => {
  await s.h.close();
});

describe('owner-based routing', () => {
  it("routes an owned guest's card to the owner's private chat, not the admin fallback", async () => {
    // The first identified conversation is gb-conv-1 in the fake; assign its owner.
    s.gb.setOwner('gb-conv-1', { name: 'Maya', email: OWNER_EMAIL });
    await s.outbox.enqueue({
      type: 'process_inbound_whatsapp',
      payload: { inboundEventId: 'e', message: inbound() },
      idempotencyKey: 'msg:wamid.owned',
    });
    await s.drain(6);
    expect(s.telegram.sends).toHaveLength(1);
    expect(String(s.telegram.sends[0]!.chatId)).toBe(OWNER_CHAT);
    expect(String(s.telegram.sends[0]!.chatId)).not.toBe(CHAT);
    // routing was persisted on the conversation
    const convo = (await s.q(`select owner_email, assignment_state, routing_to from conversations`))[0]!;
    expect(convo.owner_email).toBe(OWNER_EMAIL);
    expect(convo.assignment_state).toBe('assigned');
    expect(convo.routing_to).toBe('owner');
  });

  it('an unassigned guest with no registered recipients falls back to the admin chat', async () => {
    // A fresh guest (distinct phone => new GB conversation, no owner) routes to brand_agents with
    // empty recipients => admin fallback.
    await s.outbox.enqueue({
      type: 'process_inbound_whatsapp',
      payload: { inboundEventId: 'e', message: inbound({ from: '+1 555 0200', providerMessageId: 'wamid.unassigned' }) },
      idempotencyKey: 'msg:wamid.unassigned',
    });
    await s.drain(6);
    expect(s.telegram.sends).toHaveLength(1);
    expect(String(s.telegram.sends[0]!.chatId)).toBe(CHAT); // admin fallback
    const convo = (await s.q(`select assignment_state from conversations`))[0]!;
    expect(convo.assignment_state).toBe('unassigned');
  });
});
