import nock from 'nock';
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { HttpGuidedBoostClient, GuidedBoostHttpError } from '../../../src/guidedboost/http-client.js';

const BASE = 'https://gb.example.test';
const KEY = 'test-key';
const hdrs = { reqheaders: { 'x-lead-api-key': KEY, accept: 'application/json' }, badheaders: ['x-agent-email'] };
const mk = (agentEmail?: string) => new HttpGuidedBoostClient({ baseUrl: `${BASE}/`, apiKey: KEY, agentEmail });
const gb = () => nock(BASE, hdrs);
const LEAD = '11111111-2222-3333-4444-555555555555';

beforeAll(() => nock.disableNetConnect());
afterEach(() => nock.cleanAll());

const identifyOk = {
  asOf: 'x', conversation_id: 'c1', matched_by: 'phone', person_id: 'p1',
  guest: { name: 'Asha K', first_name: 'Asha' },
  lead: { lead_id: 'l1', status: 'open', created: false, created_at: null },
  owner: { name: 'Sam', email: 'sam@x.test' }, trip: { name: 'Everest', starts_on: null },
  agents: { active: true, last_active_at: null, window_minutes: 45 },
};

describe('identify', () => {
  it('sends exact body and maps full response', async () => {
    const scope = gb().post('/api/messaging/identify', { brand: 'B', phone: '+1', text: 'hi', profile_name: 'Asha K' })
      .matchHeader('content-type', 'application/json').reply(200, identifyOk);
    const r = await mk().identifyGuest({ brand: 'B', phone: '+1', text: 'hi', profile_name: 'Asha K' });
    expect(r.gbConversationId).toBe('c1');
    expect(r.gbPersonId).toBe('p1');
    expect(r.gbLeadId).toBe('l1');
    expect(r.matchedBy).toBe('phone');
    expect(r.owner).toEqual({ name: 'Sam', email: 'sam@x.test' });
    expect(r.guest).toEqual({ name: 'Asha K', firstName: 'Asha' });
    expect(r.tripInfo).toEqual({ name: 'Everest' });
    expect(r.agents).toEqual({ active: true, windowMinutes: 45 });
    // transitional derived fields preserved for existing consumers
    expect(r.leadOwner).toBe('Sam');
    expect(r.trip).toBe('Everest');
    expect(r.guestFirstName).toBe('Asha');
    scope.done();
  });
  it('omits profile_name when absent; owner falls back to email', async () => {
    const scope = gb().post('/api/messaging/identify', { brand: 'B', phone: '+1', text: null })
      .reply(200, { ...identifyOk, owner: { name: null, email: 'sam@x.test' } });
    expect((await mk().identifyGuest({ brand: 'B', phone: '+1', text: null })).leadOwner).toBe('sam@x.test');
    scope.done();
  });
  it('new-lead response: owner/trip null -> undefined', async () => {
    gb().post('/api/messaging/identify').reply(200, {
      ...identifyOk, matched_by: 'new', owner: null, trip: null,
      lead: { lead_id: 'l2', status: null, created: true, created_at: 't' },
    });
    const r = await mk().identifyGuest({ brand: 'B', phone: '+1', text: 'hi' });
    expect(r.leadOwner).toBeUndefined();
    expect(r.trip).toBeUndefined();
    expect(r.matchedBy).toBe('new');
    expect(r.gbLeadId).toBe('l2');
  });
  it.each(['conversation_id', 'person_id'])('malformed: missing %s throws', async (k) => {
    gb().post('/api/messaging/identify').reply(200, { ...identifyOk, [k]: undefined });
    await expect(mk().identifyGuest({ brand: 'B', phone: '+1', text: 'hi' })).rejects.toThrow(/malformed/);
  });
  it('malformed: missing lead.lead_id throws', async () => {
    gb().post('/api/messaging/identify').reply(200, { ...identifyOk, lead: {} });
    await expect(mk().identifyGuest({ brand: 'B', phone: '+1', text: 'hi' })).rejects.toThrow(/malformed/);
  });
});

describe('record message', () => {
  it('inbound: snake_case, media array, no brand/phone', async () => {
    const scope = gb().post('/api/messaging/messages', {
      conversation_id: 'c1', channel: 'whatsapp', direction: 'inbound', provider_message_id: 'wamid.1',
      text: null,
      media: [{ type: 'image', provider_media_id: 'm1', mime_type: 'image/jpeg', filename: null, caption: 'cap' }],
      status: 'received', lead_id: LEAD, sent_at: '2026-01-01T00:00:00.000Z',
    }).reply(200, { asOf: 'x', message_id: 'gm1', created: true, conversation_id: 'c1', lead_id: LEAD, status: 'received' });
    const r = await mk().recordInboundMessage({
      conversationId: 'c1', leadId: LEAD, providerMessageId: 'wamid.1', status: 'received',
      media: { type: 'image', id: 'm1', mimeType: 'image/jpeg', caption: 'cap' }, sentAt: '2026-01-01T00:00:00.000Z',
    });
    expect(r).toEqual({ gbMessageId: 'gm1', created: true });
    scope.done();
  });
  it('inbound without media sends [] and drops non-uuid lead_id', async () => {
    const scope = gb().post('/api/messaging/messages', {
      conversation_id: 'c1', channel: 'whatsapp', direction: 'inbound', provider_message_id: 'w2',
      text: 'hi', media: [], status: 'received',
    }).reply(200, { message_id: 'gm2', created: true });
    await mk().recordInboundMessage({ conversationId: 'c1', leadId: 'gb-lead-1', providerMessageId: 'w2', text: 'hi', status: 'received' });
    scope.done();
  });
  it('outbound: agent_email from config, direction outbound, no template', async () => {
    const scope = gb().post('/api/messaging/messages', {
      conversation_id: 'c1', channel: 'whatsapp', direction: 'outbound', provider_message_id: 'wamid.9',
      text: 'out', media: [], status: 'sent', agent_email: 'a@x.test',
    }).reply(200, { message_id: 'gm9', created: true });
    expect(await mk('a@x.test').recordOutboundMessage({ conversationId: 'c1', providerMessageId: 'wamid.9', text: 'out', status: 'sent' }))
      .toEqual({ gbMessageId: 'gm9', created: true });
    scope.done();
  });
  it('outbound omits agent_email when unset', async () => {
    let body: Record<string, unknown> = {};
    gb().post('/api/messaging/messages', (b) => { body = b as Record<string, unknown>; return true; })
      .reply(200, { message_id: 'g', created: true });
    await mk().recordOutboundMessage({ conversationId: 'c1', providerMessageId: 'p', text: 't', status: 'sent' });
    expect('agent_email' in body).toBe(false);
    expect('template' in body).toBe(false);
  });
  it('duplicate (created:false) is success', async () => {
    gb().post('/api/messaging/messages').reply(200, { message_id: 'gm1', created: false });
    expect((await mk().recordInboundMessage({ conversationId: 'c1', providerMessageId: 'w', status: 'received' })).gbMessageId).toBe('gm1');
  });
  it('missing message_id throws', async () => {
    gb().post('/api/messaging/messages').reply(200, {});
    await expect(mk().recordInboundMessage({ conversationId: 'c1', providerMessageId: 'w', status: 'received' })).rejects.toThrow(/malformed/);
  });
});

describe('message status', () => {
  it('posts to /message-status with at and error', async () => {
    const scope = gb().post('/api/messaging/message-status', {
      channel: 'whatsapp', provider_message_id: 'w1', status: 'failed', at: '2026-01-01T00:00:00.000Z', error: 'boom',
    }).reply(200, { asOf: 'x', message_id: 'gm', status: 'failed', changed: true });
    await mk().updateMessageStatus({ providerMessageId: 'w1', status: 'failed', at: '2026-01-01T00:00:00.000Z', error: 'boom' });
    scope.done();
  });
  it('404 is retryable', async () => {
    gb().post('/api/messaging/message-status').reply(404, { error: 'not found' });
    const e = await mk().updateMessageStatus({ providerMessageId: 'w', status: 'sent' }).catch((x) => x);
    expect(e).toBeInstanceOf(GuidedBoostHttpError);
    expect(e.status).toBe(404);
    expect(e.retryable).toBe(true);
  });
  it('404 on messages is not retryable', async () => {
    gb().post('/api/messaging/messages').reply(404, {});
    const e = await mk().recordInboundMessage({ conversationId: 'c', providerMessageId: 'w', status: 'received' }).catch((x) => x);
    expect(e.retryable).toBe(false);
  });
});

describe('agents / activity', () => {
  it('agents: GET without query, picks first enabled telegram chat_id', async () => {
    const agents = [
      { agent_email: 'a', name: null, brands: [], app: 'telegram', chat_id: 'off', enabled: false },
      { agent_email: 'b', name: 'B', brands: ['x'], app: 'telegram', chat_id: '42', enabled: true },
    ];
    const scope = gb().get('/api/messaging/agents').reply(200, { asOf: 'x', agents });
    const r = await mk().getAgentMessagingSettings();
    expect(r.agents).toEqual(agents);
    expect(r.telegramChatId).toBe('42');
    scope.done();
  });
  it('agents: maps enabled telegram agent email + chat id; skips disabled and non-telegram', async () => {
    const agents = [
      { agent_email: 'off@x', name: null, brands: ['HW'], app: 'telegram', chat_id: '1', enabled: false },
      { agent_email: 'wa@x', name: null, brands: ['HW'], app: 'whatsapp', chat_id: '2', enabled: true },
      { agent_email: 'other@x', name: null, brands: ['XX'], app: 'telegram', chat_id: '3', enabled: true },
      { agent_email: 'hw@x', name: 'D', brands: ['HW'], app: 'telegram', chat_id: '4', enabled: true },
    ];
    gb().get('/api/messaging/agents').reply(200, { asOf: 'x', agents });
    const r = await mk().getAgentMessagingSettings({ brand: 'Himalayan Wonders' });
    expect(r.telegramAgentEmail).toBe('hw@x');
    expect(r.telegramChatId).toBe('4');
  });
  it('agents: only disabled/non-telegram -> no identity, no throw', async () => {
    const agents = [{ agent_email: 'o@x', name: null, brands: [], app: 'telegram', chat_id: '1', enabled: false }];
    gb().get('/api/messaging/agents').reply(200, { asOf: 'x', agents });
    expect(await mk().getAgentMessagingSettings()).toEqual({ agents });
  });
  it('agents: empty chat_id/email do not shadow a later candidate; none -> undefined', async () => {
    const agents = [
      { agent_email: '', name: null, brands: ['HW'], app: 'telegram', chat_id: '', enabled: true },
      { agent_email: 'real@x', name: null, brands: [], app: 'telegram', chat_id: '9', enabled: true },
    ];
    gb().get('/api/messaging/agents').reply(200, { asOf: 'x', agents });
    const r = await mk().getAgentMessagingSettings();
    expect(r.telegramAgentEmail).toBe('real@x');
    expect(r.telegramChatId).toBe('9');
    // An agent row with no agent_email is malformed and is dropped on parse.
    const empty = [{ agent_email: '', name: null, brands: [], app: 'telegram', chat_id: '', enabled: true }];
    gb().get('/api/messaging/agents').reply(200, { asOf: 'x', agents: empty });
    expect(await mk().getAgentMessagingSettings()).toEqual({ agents: [] });
  });
  it('agents: empty list does not throw', async () => {
    gb().get('/api/messaging/agents').reply(200, { asOf: 'x', agents: [] });
    expect(await mk().getAgentMessagingSettings()).toEqual({ agents: [] });
  });
  it('activity: GET without query, maps agents.active', async () => {
    const scope = gb().get('/api/messaging/activity')
      .reply(200, { asOf: 'x', agents: { active: true, last_active_at: null, window_minutes: 45 } });
    expect(await mk().getAgentActivity()).toEqual({ active: true, activeWithin45Min: true, windowMinutes: 45 });
    scope.done();
  });
});

describe('error policy', () => {
  it.each([400, 401, 403, 422])('%i is not retryable', async (code) => {
    gb().post('/api/messaging/identify').reply(code, { error: 'x', fields: {} });
    const e = await mk().identifyGuest({ brand: 'B', phone: '1', text: null }).catch((x) => x);
    expect(e.status).toBe(code);
    expect(e.retryable).toBe(false);
  });
  // H7: failures about the service's ACCESS to GB are incidents (pause, don't dead-letter).
  it.each([
    [401, { error: 'Unauthorized' }, 'guided_boost_auth'],
    [403, { error: 'This key may not messaging; allowed: none' }, 'guided_boost_scope'],
    [403, { error: 'This key reads /api/messaging/* only' }, 'guided_boost_scope'],
    [503, { error: 'channel_messages: apply migration 20261209090000 first' }, 'guided_boost_unavailable'],
  ])('%i %j is an operational incident (%s)', async (code, body, incident) => {
    gb().post('/api/messaging/identify').reply(code, body);
    const e = await mk().identifyGuest({ brand: 'B', phone: '1', text: null }).catch((x) => x);
    expect(e.incident).toBe(incident);
  });
  it('a request-level 403 (e.g. claim: "not an agent on the team") is NOT an incident — stays permanent', async () => {
    gb().post('/api/messaging/claim').reply(403, { error: 'x@y is not an agent on the team' });
    const e = await mk().claimGuest({ conversationId: 'c:HW', agentEmail: 'x@y' }).catch((x) => x);
    expect(e.incident).toBeUndefined();
    expect(e.retryable).toBe(false);
  });
  it('400 and 5xx are not incidents', async () => {
    gb().post('/api/messaging/identify').reply(400, { error: 'brand and phone are required' });
    expect((await mk().identifyGuest({ brand: 'B', phone: '1', text: null }).catch((x) => x)).incident).toBeUndefined();
    gb().post('/api/messaging/identify').reply(500, {});
    expect((await mk().identifyGuest({ brand: 'B', phone: '1', text: null }).catch((x) => x)).incident).toBeUndefined();
  });
  it.each([500, 502, 503, 429, 408])('%i is retryable', async (code) => {
    gb().post('/api/messaging/identify').reply(code, {});
    const e = await mk().identifyGuest({ brand: 'B', phone: '1', text: null }).catch((x) => x);
    expect(e.retryable).toBe(true);
  });
  it('network error / timeout is retryable with no status', async () => {
    gb().post('/api/messaging/identify').replyWithError('socket hang up');
    const e = await mk().identifyGuest({ brand: 'B', phone: '1', text: null }).catch((x) => x);
    expect(e).toBeInstanceOf(GuidedBoostHttpError);
    expect(e.status).toBeUndefined();
    expect(e.retryable).toBe(true);
  });
  it('truncates body and never leaks the key', async () => {
    gb().post('/api/messaging/identify').reply(400, 'y'.repeat(2000));
    const e = await mk().identifyGuest({ brand: 'B', phone: '1', text: null }).catch((x) => x);
    expect(e.message.length).toBeLessThan(650);
    expect(e.message).not.toContain(KEY);
  });
  it('constructor requires baseUrl and apiKey', () => {
    expect(() => new HttpGuidedBoostClient({ baseUrl: BASE })).toThrow();
  });
});
