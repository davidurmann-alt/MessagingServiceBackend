import nock from 'nock';
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { HttpGuidedBoostClient, GuidedBoostHttpError } from '../../../src/guidedboost/http-client.js';

const BASE = 'https://gb.example.test';
const KEY = 'test-key';
const hdrs = { reqheaders: { 'x-lead-api-key': KEY, accept: 'application/json' }, badheaders: ['x-agent-email'] };
const mk = () => new HttpGuidedBoostClient({ baseUrl: `${BASE}/`, apiKey: KEY });
const gb = () => nock(BASE, hdrs);

beforeAll(() => nock.disableNetConnect());
afterEach(() => nock.cleanAll());

describe('agent-link', () => {
  it('posts { phone, chat_id } and maps linked:true + agent', async () => {
    const scope = gb().post('/api/messaging/agent-link', { phone: '+15550004444', chat_id: '987654' })
      .reply(200, { asOf: 'x', linked: true, agent: {
        agent_email: 'sue@hw.test', name: 'Sue', urgent: false, brands: ['HW', 'AH'],
        app: 'telegram', chat_id: '987654', enabled: true } });
    const r = await mk().linkAgent({ phone: '+15550004444', chatId: '987654' });
    expect(r.linked).toBe(true);
    expect(r.agent?.agent_email).toBe('sue@hw.test');
    expect(r.agent?.chat_id).toBe('987654');
    scope.done();
  });
  it('maps linked:false with no agent (no reason leaked)', async () => {
    gb().post('/api/messaging/agent-link').reply(200, { linked: false, agent: null });
    const r = await mk().linkAgent({ phone: '+1', chatId: '1' });
    expect(r).toEqual({ linked: false, agent: null });
  });
});

describe('relay-messages', () => {
  it('posts snake_case line and maps recorded:true + created', async () => {
    const scope = gb().post('/api/messaging/relay-messages', {
      chat_id: '987654', direction: 'to_agent', provider_message_id: '41', kind: 'card',
      text: 'HW card', conversation_id: 'c:HW', lead_id: 'l1', sent_at: '2026-12-21T11:00:00Z',
    }).reply(201, { message_id: 'r1', created: true, agent_email: 'sue@hw.test', recorded: true });
    const r = await mk().recordRelayMessage({
      chatId: '987654', direction: 'to_agent', kind: 'card', providerMessageId: '41',
      text: 'HW card', conversationId: 'c:HW', leadId: 'l1', sentAt: '2026-12-21T11:00:00Z',
    });
    expect(r).toEqual({ messageId: 'r1', created: true, agentEmail: 'sue@hw.test', recorded: true });
    scope.done();
  });
  it('unknown chat -> recorded:false', async () => {
    gb().post('/api/messaging/relay-messages').reply(200, { recorded: false });
    expect((await mk().recordRelayMessage({ chatId: '0', direction: 'from_agent', providerMessageId: '9' })).recorded).toBe(false);
  });
});

describe('claim', () => {
  it('win -> claimed:true with owner + also_assigned', async () => {
    const scope = gb().post('/api/messaging/claim', { conversation_id: 'c:HW', agent_email: 'sue@hw.test' })
      .reply(200, { claimed: true, conversation_id: 'c:HW', lead_id: 'l1',
        owner: { name: 'Sue', email: 'sue@hw.test' }, also_assigned: 1 });
    const r = await mk().claimGuest({ conversationId: 'c:HW', agentEmail: 'sue@hw.test' });
    expect(r.claimed).toBe(true);
    expect(r.owner).toEqual({ name: 'Sue', email: 'sue@hw.test' });
    expect(r.alsoAssigned).toBe(1);
    scope.done();
  });
  it('409 lost is an outcome (not thrown): claimed:false, why, owner', async () => {
    gb().post('/api/messaging/claim').reply(409, {
      claimed: false, why: 'owned', error: 'Latisha has this guest.',
      owner: { name: 'Latisha', email: 'latisha@hw.test' },
    });
    const r = await mk().claimGuest({ conversationId: 'c:HW', agentEmail: 'sue@hw.test' });
    expect(r.claimed).toBe(false);
    expect(r.why).toBe('owned');
    expect(r.owner).toEqual({ name: 'Latisha', email: 'latisha@hw.test' });
  });
  it('already-owned -> claimed:true, already:true', async () => {
    gb().post('/api/messaging/claim').reply(200, { claimed: true, already: true, owner: { name: 'Sue', email: 'sue@hw.test' } });
    const r = await mk().claimGuest({ conversationId: 'c:HW', agentEmail: 'sue@hw.test' });
    expect(r.already).toBe(true);
  });
  // GB (origin/main ClaimResult) sends taken_from as `string | null`.
  it('takeover: taken_from as a STRING (GB shape) is kept as the previous owner', async () => {
    const scope = gb().post('/api/messaging/claim', { conversation_id: 'c:HW', agent_email: 'sue@hw.test', reason: 'mine from Oct' })
      .reply(200, { claimed: true, owner: { name: 'Sue', email: 'sue@hw.test' },
        taken_from: 'Rafael', previous_notified: true, also_assigned: 0 });
    const r = await mk().claimGuest({ conversationId: 'c:HW', agentEmail: 'sue@hw.test', reason: 'mine from Oct' });
    expect(r.takenFrom).toBe('Rafael');
    expect(r.previousNotified).toBe(true);
    expect(r.owner).toEqual({ name: 'Sue', email: 'sue@hw.test' }); // ownership parse unchanged
    scope.done();
  });
  it('takeover: taken_from null stays null', async () => {
    gb().post('/api/messaging/claim').reply(200, { claimed: true, owner: { name: 'Sue', email: 'sue@hw.test' }, taken_from: null, previous_notified: false });
    const r = await mk().claimGuest({ conversationId: 'c:HW', agentEmail: 'sue@hw.test', reason: 'r' });
    expect(r.takenFrom).toBeNull();
    expect(r.previousNotified).toBe(false);
  });
  it('takeover: a legacy object taken_from is reduced to its name (else email)', async () => {
    gb().post('/api/messaging/claim').reply(200, { claimed: true, owner: { name: 'Sue', email: 'sue@hw.test' }, taken_from: { name: 'Rafael', email: 'rafael@hw.test' } });
    expect((await mk().claimGuest({ conversationId: 'c:HW', agentEmail: 'sue@hw.test', reason: 'r' })).takenFrom).toBe('Rafael');
    gb().post('/api/messaging/claim').reply(200, { claimed: true, owner: { name: 'Sue', email: 'sue@hw.test' }, taken_from: { email: 'rafael@hw.test' } });
    expect((await mk().claimGuest({ conversationId: 'c:HW', agentEmail: 'sue@hw.test', reason: 'r' })).takenFrom).toBe('rafael@hw.test');
  });
  it('takeover: empty/malformed taken_from becomes null (never throws)', async () => {
    for (const bad of ['', 42, {}, []]) {
      gb().post('/api/messaging/claim').reply(200, { claimed: true, owner: { name: 'Sue', email: 'sue@hw.test' }, taken_from: bad });
      expect((await mk().claimGuest({ conversationId: 'c:HW', agentEmail: 'sue@hw.test', reason: 'r' })).takenFrom).toBeNull();
    }
  });
  it('no taken_from key -> takenFrom absent (ordinary claim)', async () => {
    gb().post('/api/messaging/claim').reply(200, { claimed: true, owner: { name: 'Sue', email: 'sue@hw.test' }, also_assigned: 0 });
    const r = await mk().claimGuest({ conversationId: 'c:HW', agentEmail: 'sue@hw.test' });
    expect('takenFrom' in r).toBe(false);
  });
  it('403 (not on team / wrong brand) is thrown and not retryable', async () => {
    gb().post('/api/messaging/claim').reply(403, { error: 'not an agent' });
    const e = await mk().claimGuest({ conversationId: 'c:HW', agentEmail: 'x@y' }).catch((x) => x);
    expect(e).toBeInstanceOf(GuidedBoostHttpError);
    expect(e.status).toBe(403);
    expect(e.retryable).toBe(false);
  });
});

describe('release', () => {
  it('released -> to + owner + routing + note', async () => {
    const scope = gb().post('/api/messaging/release', {
      conversation_id: 'c:HW', agent_email: 'sue@hw.test', note: 'Rafael\'s guest', guest_email: 'maya@x.org',
    }).reply(200, { released: true, to: 'owner', conversation_id: 'c:HW', note: 'Rafael\'s guest',
      owner: { name: 'Rafael', email: 'rafael@hw.test' },
      routing: { to: 'owner', recipients: [{ agent_email: 'rafael@hw.test', name: 'Rafael' }] } });
    const r = await mk().releaseGuest({ conversationId: 'c:HW', agentEmail: 'sue@hw.test', note: "Rafael's guest", guestEmail: 'maya@x.org' });
    expect(r.released).toBe(true);
    expect(r.to).toBe('owner');
    expect(r.routing?.recipients).toEqual([{ agentEmail: 'rafael@hw.test', name: 'Rafael' }]);
    scope.done();
  });
  it('ask (released:false) is parsed, not thrown', async () => {
    gb().post('/api/messaging/release').reply(200, { released: false, conversation_id: 'c:HW',
      ask: { question: 'Whose guest?', answers: ['guest_email', 'to_agent_email', 'unknown'],
        agents: [{ agent_email: 'rafael@hw.test', name: 'Rafael' }] } });
    const r = await mk().releaseGuest({ conversationId: 'c:HW', agentEmail: 'sue@hw.test', note: 'not sure', unknown: true });
    expect(r.released).toBe(false);
    expect(r.ask?.answers).toEqual(['guest_email', 'to_agent_email', 'unknown']);
    expect(r.ask?.agents).toEqual([{ agentEmail: 'rafael@hw.test', name: 'Rafael' }]);
  });
  it('400 (missing note) is thrown, not retryable', async () => {
    gb().post('/api/messaging/release').reply(400, { error: 'note required', fields: ['note'] });
    const e = await mk().releaseGuest({ conversationId: 'c:HW', agentEmail: 'a@b', note: '' }).catch((x) => x);
    expect(e.status).toBe(400);
    expect(e.retryable).toBe(false);
    expect(e.body).toMatchObject({ error: 'note required' });
  });
});

describe('conversations', () => {
  it('mine: sets agent_email + brand + days and maps rows', async () => {
    const scope = gb().get('/api/messaging/conversations').query({ agent_email: 'sue@hw.test', brand: 'HW', days: '14' })
      .reply(200, { asOf: 'x', conversations: [
        { conversation_id: 'c:HW', lead_id: 'l1', brand: 'HW', guest_first_name: 'Maya',
          last_direction: 'inbound', awaiting_reply: true, waiting_minutes: 95,
          owner: { name: 'Sue', email: 'sue@hw.test' }, crm_url: 'https://x/leads/1' } ] });
    const r = await mk().listConversations({ agentEmail: 'sue@hw.test', brand: 'HW', days: 14 });
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ conversationId: 'c:HW', guestFirstName: 'Maya', awaitingReply: true,
      owner: { name: 'Sue', email: 'sue@hw.test' } });
    scope.done();
  });
  it('unassigned + awaiting flags', async () => {
    const scope = gb().get('/api/messaging/conversations').query({ unassigned: '1' }).reply(200, { conversations: [] });
    expect(await mk().listConversations({ unassigned: true })).toEqual([]);
    scope.done();
  });
});

describe('link-email', () => {
  it('linked guest -> owner', async () => {
    const scope = gb().post('/api/messaging/link-email', { conversation_id: 'c:HW', email: 'maya@x.org' })
      .reply(200, { conversation_id: 'c:HW', linked: true, owner: { name: 'Latisha', email: 'latisha@hw.test' } });
    const r = await mk().linkEmail({ conversationId: 'c:HW', email: 'maya@x.org' });
    expect(r).toEqual({ conversationId: 'c:HW', linked: true, owner: { name: 'Latisha', email: 'latisha@hw.test' } });
    scope.done();
  });
  it("nobody's address -> linked:false, owner:null", async () => {
    gb().post('/api/messaging/link-email').reply(200, { conversation_id: 'c:HW', linked: false, owner: null });
    expect((await mk().linkEmail({ conversationId: 'c:HW', email: 'x@y' })).linked).toBe(false);
  });
});

describe('trips', () => {
  it('maps trips with departures; honours brand + package_code query', async () => {
    const scope = gb().get('/api/messaging/trips').query({ brand: 'HW', package_code: 'NP-EBC' }).reply(200, { trips: [
      { package_code: 'NP-EBC', name: 'EBC 14', published_price: 1850, retired: false, card_version: 2,
        departures: [{ departure_id: 'd1', starts_on: '2027-03-16', published_price: 1850, currency: 'USD', availability: 'likely_available' }] } ] });
    const r = await mk().listTrips({ brand: 'HW', packageCode: 'NP-EBC' });
    expect(r[0]).toMatchObject({ packageCode: 'NP-EBC', publishedPrice: 1850, retired: false, cardVersion: 2 });
    expect(r[0]!.departures[0]).toMatchObject({ availability: 'likely_available', publishedPrice: 1850 });
    scope.done();
  });
  it('propose card -> PUT; 201 => created', async () => {
    gb().put('/api/messaging/trips', { brand: 'HW', package_code: 'NP-EBC', card: { x: 1 } }).reply(201, {});
    expect(await mk().proposeTripCard({ brand: 'HW', packageCode: 'NP-EBC', card: { x: 1 } })).toEqual({ created: true });
  });
});

describe('knowledge', () => {
  it('lists approved entries; passes updated_since', async () => {
    const scope = gb().get('/api/messaging/knowledge').query({ brand: 'HW', updated_since: '2026-12-16T12:00:00Z' }).reply(200, { entries: [
      { id: 'k1', brand: 'HW', question: 'Visa?', answer: 'Yes', status: 'approved', version: 3 } ] });
    const r = await mk().listKnowledge({ brand: 'HW', updatedSince: '2026-12-16T12:00:00Z' });
    expect(r[0]).toMatchObject({ id: 'k1', status: 'approved', answer: 'Yes' });
    scope.done();
  });
  it('retired entry (answer null) is still parsed so caller can drop it', async () => {
    gb().get('/api/messaging/knowledge').query(true).reply(200, { entries: [
      { id: 'k2', brand: 'HW', question: 'Old?', answer: null, status: 'retired' } ] });
    const r = await mk().listKnowledge({ brand: 'HW' });
    expect(r[0]).toMatchObject({ status: 'retired', answer: null });
  });
  it('propose knowledge -> id + created', async () => {
    const scope = gb().post('/api/messaging/knowledge', { brand: 'HW', question: 'Sleeping bag?', source: 'agent_answer', answer: 'Yes', review_on: null })
      .reply(201, { id: 'k9', created: true });
    const r = await mk().proposeKnowledge({ brand: 'HW', question: 'Sleeping bag?', source: 'agent_answer', answer: 'Yes', reviewOn: null });
    expect(r).toEqual({ id: 'k9', created: true });
    scope.done();
  });
  it('knowledge-use posts needed_agent per entry', async () => {
    const scope = gb().post('/api/messaging/knowledge-use', { uses: [{ id: 'k1', needed_agent: false }] }).reply(200, {});
    await mk().recordKnowledgeUse([{ id: 'k1', neededAgent: false }]);
    scope.done();
  });
});

describe('conversation-facts', () => {
  it('posts the report and maps changed/learned/questions_logged', async () => {
    const scope = gb().post('/api/messaging/conversation-facts', (b) => {
      const body = b as Record<string, unknown>;
      return body.conversation_id === 'c:HW' && body.version === 1
        && (body.assistant as Record<string, unknown>).handed_to_person === false;
    }).reply(200, { conversation_id: 'c:HW', lead_id: 'l1', changed: true, learned: 3, questions_logged: 1 });
    const r = await mk().recordConversationFacts({
      conversationId: 'c:HW', leadId: 'l1', version: 1, at: '2026-12-16T12:00:00Z',
      learned: { dates: 'March', fitness: null }, assistant: { handedToPerson: false, unanswered: ['Sleeping bag?'] },
      messages: { inbound: 6, outbound: 5 }, summary: 'Two adults',
    });
    expect(r).toEqual({ conversationId: 'c:HW', leadId: 'l1', changed: true, learned: 3, questionsLogged: 1 });
    scope.done();
  });
  it('older report -> changed:false', async () => {
    gb().post('/api/messaging/conversation-facts').reply(200, { conversation_id: 'c:HW', changed: false });
    expect((await mk().recordConversationFacts({ conversationId: 'c:HW', version: 1, at: '2020-01-01T00:00:00Z' })).changed).toBe(false);
  });
});
