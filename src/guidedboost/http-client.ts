import type { MediaRef } from '../providers/provider.types.js';
import {
  GuidedBoostHttpError,
  type AgentActivity,
  type AgentLinkRequest,
  type AgentLinkResult,
  type AgentRef,
  type AgentSettings,
  type Brief,
  type ClaimRequest,
  type ClaimResult,
  type ConversationFactsRequest,
  type ConversationFactsResult,
  type ConversationSummary,
  type GbAgent,
  type GuidedBoostClient,
  type IdentifyCase,
  type IdentifyRequest,
  type IdentifyResult,
  type KnowledgeEntry,
  type KnowledgeUse,
  type LinkEmailRequest,
  type LinkEmailResult,
  type ListConversationsQuery,
  type ListKnowledgeQuery,
  type ListTripsQuery,
  type Owner,
  type ProposeKnowledgeRequest,
  type ProposeKnowledgeResult,
  type ProposeTripCardRequest,
  type RecordInboundRequest,
  type RecordOutboundRequest,
  type RecordResult,
  type RelayMessageRequest,
  type RelayMessageResult,
  type ReleaseAsk,
  type ReleaseRequest,
  type ReleaseResult,
  type Routing,
  type RoutingTo,
  type StatusUpdateRequest,
  type Trip,
  type TripDeparture,
  type TripInfo,
} from './client.js';

export { GuidedBoostHttpError };

export interface HttpGuidedBoostOpts {
  baseUrl?: string;
  apiKey?: string;
  agentEmail?: string;
  timeoutMs?: number;
}

// ---------------------------------------------------------------------------
// This is the ONLY place GB transport, paths, methods, JSON keys and mapping live.
// Contract: messaging.md. Non-2xx => GuidedBoostHttpError (`.status`, `.retryable`, `.body`);
// the outbox worker handles retry. No retry here. Permanent errors (400/401/403/409) are not retried.
// ---------------------------------------------------------------------------
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_BODY_IN_ERROR = 300;

/** 5xx (incl. 503), 429, 408 are transient; 404 is transient only for message-status. */
function isRetryable(status: number, retry404: boolean): boolean {
  if (status >= 500 || status === 429 || status === 408) return true;
  return status === 404 && retry404;
}

/**
 * Failures about the service's ACCESS to GB rather than one request (GB lead-api.server.ts `authorize`):
 *  - 401: the key is missing/wrong/revoked.
 *  - 403 whose error starts "This key ...": the key is not scoped for this call or path. Other 403s
 *    (e.g. claim's "<email> is not an agent on the team") are about the request and stay permanent.
 *  - 503: GB "not configured" or a messaging migration not applied ("keep the message and retry").
 */
function incidentFor(status: number, body: Record<string, unknown> | undefined): GuidedBoostHttpError['incident'] {
  if (status === 401) return 'guided_boost_auth';
  if (status === 403 && typeof body?.error === 'string' && /^This key\b/.test(body.error)) return 'guided_boost_scope';
  if (status === 503) return 'guided_boost_unavailable';
  return undefined;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const bool = (v: unknown): boolean | undefined => (typeof v === 'boolean' ? v : undefined);

function requireStr(v: unknown, what: string): string {
  const s = str(v);
  if (s === undefined) throw new Error(`Guided Boost malformed response: missing ${what}`);
  return s;
}

interface CallResult {
  status: number;
  data: unknown;
}

interface CallOpts {
  retry404?: boolean;
  /** Non-2xx statuses that are an EXPECTED outcome (e.g. claim 409): returned, not thrown. */
  accept?: number[];
}

async function call(
  opts: HttpGuidedBoostOpts,
  method: 'GET' | 'POST' | 'PUT',
  path: string,
  body?: unknown,
  co: CallOpts = {},
): Promise<CallResult> {
  const base = (opts.baseUrl ?? '').replace(/\/+$/, '');
  const headers: Record<string, string> = {
    'X-Lead-API-Key': opts.apiKey ?? '',
    Accept: 'application/json',
  };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let res: Response;
  let text: string;
  try {
    res = await fetch(base + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
    text = await res.text();
  } catch (err) {
    // network / timeout / abort: no status, retryable. Message never includes headers or the body.
    const reason = err instanceof Error ? err.name : 'error';
    throw new GuidedBoostHttpError(undefined, `Guided Boost ${method} ${path} transport failure (${reason})`, true);
  }
  let data: unknown = undefined;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      if (res.ok) throw new Error(`Guided Boost ${method} ${path}: invalid JSON in 2xx response`);
      // non-2xx with non-JSON body: fall through to the error path with no parsed body.
    }
  }
  if (!res.ok && !(co.accept ?? []).includes(res.status)) {
    const bodyObj = isObj(data) ? data : undefined;
    // The GB error body (`{ error, fields }`) is bounded; never log it, but carry it for the caller.
    throw new GuidedBoostHttpError(
      res.status,
      `Guided Boost ${method} ${path} failed: ${res.status} ${text.slice(0, MAX_BODY_IN_ERROR)}`,
      isRetryable(res.status, co.retry404 ?? false),
      bodyObj,
      incidentFor(res.status, bodyObj),
    );
  }
  return { status: res.status, data: data ?? {} };
}

// ---------------------------------------------------------------------------
// shared parsers
// ---------------------------------------------------------------------------

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseAgentRefs(v: unknown): AgentRef[] {
  if (!Array.isArray(v)) return [];
  const out: AgentRef[] = [];
  for (const a of v) {
    if (!isObj(a)) continue;
    const email = str(a.agent_email);
    if (!email) continue;
    out.push({ agentEmail: email, name: str(a.name) ?? email });
  }
  return out;
}

/**
 * claim `taken_from`. Guided Boost sends a string naming the previous owner (or null). An object
 * `{ name, email }` is also accepted for safety and reduced to its name (else email). Anything
 * else (empty string, number, malformed object) is null — never a crash.
 */
function parseTakenFrom(v: unknown): string | null {
  const s = str(v);
  if (s !== undefined) return s;
  if (isObj(v)) return str(v.name) ?? str(v.email) ?? null;
  return null;
}

function parseOwner(v: unknown): Owner | null {
  if (!isObj(v)) return null;
  const email = str(v.email);
  if (!email) return null;
  return { name: str(v.name) ?? email, email };
}

function parseTripInfo(v: unknown): TripInfo | null {
  if (!isObj(v)) return null;
  const name = str(v.name);
  if (!name) return null;
  const state = v.state === 'upcoming' || v.state === 'travelling' ? v.state : undefined;
  return {
    name,
    ...(str(v.starts_on) ? { startsOn: str(v.starts_on) } : {}),
    ...(str(v.ends_on) ? { endsOn: str(v.ends_on) } : {}),
    ...(state ? { state } : {}),
  };
}

function parseRouting(v: unknown): Routing | undefined {
  if (!isObj(v)) return undefined;
  const to = v.to;
  const toVal: RoutingTo | undefined =
    to === 'brand_agents' || to === 'owner' || to === 'admins' ? to : undefined;
  if (!toVal) return undefined;
  let unanswered: Routing['unanswered'] = null;
  if (isObj(v.unanswered)) {
    const after = num(v.unanswered.after_minutes);
    if (after !== undefined) unanswered = { afterMinutes: after, tell: parseAgentRefs(v.unanswered.tell) };
  }
  const urgent = isObj(v.urgent) ? parseAgentRefs(v.urgent.recipients) : [];
  return {
    to: toVal,
    recipients: parseAgentRefs(v.recipients),
    unanswered,
    urgent: { recipients: urgent },
    travellingNow: bool(v.travelling_now) ?? false,
  };
}

function parseCase(v: unknown): IdentifyCase | undefined {
  if (!isObj(v)) return undefined;
  const n = num(v.number);
  const name = str(v.name);
  const mode = v.mode === 'converse' || v.mode === 'take_message' ? v.mode : undefined;
  if (n === undefined || !name || !mode) return undefined;
  if (n < 1 || n > 5) return undefined;
  return { number: n as IdentifyCase['number'], name: name as IdentifyCase['name'], mode };
}

function parseBrief(v: unknown): Brief | null {
  if (!isObj(v)) return null;
  const b: Brief = {};
  if (str(v.stage)) b.stage = str(v.stage);
  if (num(v.enquiries) !== undefined) b.enquiries = num(v.enquiries);
  if ('trip_of_interest' in v) b.tripOfInterest = str(v.trip_of_interest) ?? null;
  if (isObj(v.last_contact) && str(v.last_contact.at))
    b.lastContact = { at: str(v.last_contact.at)!, kind: str(v.last_contact.kind) ?? '' };
  if (isObj(v.call) && str(v.call.starts_at))
    b.call = { startsAt: str(v.call.starts_at)!, agentName: str(v.call.agent_name) ?? '' };
  b.booking = parseTripInfo(v.booking);
  return b;
}

function parseRecordResult(data: unknown, status: number): RecordResult {
  const o = isObj(data) ? data : {};
  return {
    gbMessageId: requireStr(o.message_id, 'message_id'),
    created: bool(o.created) ?? status === 201,
  };
}

function mediaArray(m: MediaRef | undefined): Record<string, unknown>[] {
  if (!m) return [];
  return [{
    type: m.type,
    provider_media_id: m.id ?? null,
    mime_type: m.mimeType ?? null,
    filename: m.filename ?? null,
    caption: m.caption ?? null,
  }];
}

function messageBody(
  direction: 'inbound' | 'outbound',
  req: RecordInboundRequest | RecordOutboundRequest,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    conversation_id: req.conversationId,
    channel: 'whatsapp',
    direction,
    provider_message_id: req.providerMessageId,
    text: req.text ?? null,
    media: mediaArray(req.media),
    status: req.status,
  };
  if (req.leadId && UUID_RE.test(req.leadId)) body.lead_id = req.leadId;
  if (req.sentAt) body.sent_at = req.sentAt;
  return body;
}

const PHASE1_BRAND_CODE = 'hw';

/** First enabled telegram agent; with several, prefer one serving HW / the given brand. */
function pickTelegramAgent(
  list: GbAgent[],
  brand: string | undefined,
  field: 'agent_email' | 'chat_id',
): GbAgent | undefined {
  const tg = list.filter((a) => isObj(a) && a.app === 'telegram' && a.enabled === true && str(a[field]));
  const wanted = new Set([PHASE1_BRAND_CODE, ...(brand ? [brand.toLowerCase()] : [])]);
  const serves = (a: GbAgent) =>
    Array.isArray(a.brands) && a.brands.some((b) => typeof b === 'string' && wanted.has(b.toLowerCase()));
  return tg.find(serves) ?? tg[0];
}

function parseGbAgent(v: unknown): GbAgent | null {
  if (!isObj(v)) return null;
  const email = str(v.agent_email);
  if (!email) return null;
  return {
    agent_email: email,
    name: str(v.name) ?? null,
    brands: Array.isArray(v.brands) ? v.brands.filter((b): b is string => typeof b === 'string') : [],
    app: str(v.app) ?? 'telegram',
    chat_id: str(v.chat_id) ?? '',
    enabled: bool(v.enabled) ?? false,
    ...(bool(v.urgent) !== undefined ? { urgent: bool(v.urgent) } : {}),
  };
}

function parseTrip(v: unknown): Trip | null {
  if (!isObj(v)) return null;
  const code = str(v.package_code);
  const name = str(v.name);
  if (!code || !name) return null;
  const departures: TripDeparture[] = Array.isArray(v.departures)
    ? v.departures.filter(isObj).map((d) => ({
        ...(str(d.departure_id) ? { departureId: str(d.departure_id) } : {}),
        ...(str(d.starts_on) ? { startsOn: str(d.starts_on) } : {}),
        ...(str(d.ends_on) ? { endsOn: str(d.ends_on) } : {}),
        ...(num(d.published_price) !== undefined ? { publishedPrice: num(d.published_price) } : {}),
        ...(str(d.currency) ? { currency: str(d.currency) } : {}),
        ...(typeof d.availability === 'string' ? { availability: d.availability as TripDeparture['availability'] } : {}),
        ...(str(d.fetched_at) ? { fetchedAt: str(d.fetched_at) } : {}),
      }))
    : [];
  return {
    packageCode: code,
    name,
    ...(str(v.url) ? { url: str(v.url) } : {}),
    ...(num(v.days) !== undefined ? { days: num(v.days) } : {}),
    ...(str(v.country) ? { country: str(v.country) } : {}),
    ...(str(v.trip_type) ? { tripType: str(v.trip_type) } : {}),
    ...(str(v.group_size) ? { groupSize: str(v.group_size) } : {}),
    ...(num(v.published_price) !== undefined ? { publishedPrice: num(v.published_price) } : {}),
    retired: bool(v.retired) ?? false,
    ...(str(v.package_fetched_at) ? { packageFetchedAt: str(v.package_fetched_at) } : {}),
    card: isObj(v.card) ? v.card : null,
    ...(num(v.card_version) !== undefined ? { cardVersion: num(v.card_version) } : {}),
    ...(str(v.card_approved_at) ? { cardApprovedAt: str(v.card_approved_at) } : {}),
    departures,
  };
}

function parseKnowledge(v: unknown): KnowledgeEntry | null {
  if (!isObj(v)) return null;
  const id = str(v.id);
  const brand = str(v.brand);
  const question = str(v.question);
  const status = v.status;
  const statusVal =
    status === 'approved' || status === 'draft' || status === 'retired' || status === 'question'
      ? status
      : undefined;
  if (!id || !brand || !question || !statusVal) return null;
  return {
    id,
    brand,
    question,
    answer: str(v.answer) ?? null,
    ...(str(v.topic) ? { topic: str(v.topic) } : {}),
    ...(typeof v.source === 'string' ? { source: v.source as KnowledgeEntry['source'] } : {}),
    status: statusVal,
    ...('review_on' in v ? { reviewOn: str(v.review_on) ?? null } : {}),
    ...(bool(v.review_due) !== undefined ? { reviewDue: bool(v.review_due) } : {}),
    ...(num(v.version) !== undefined ? { version: num(v.version) } : {}),
    ...(num(v.uses) !== undefined ? { uses: num(v.uses) } : {}),
    ...(num(v.needed_agent) !== undefined ? { neededAgent: num(v.needed_agent) } : {}),
    ...(num(v.asked) !== undefined ? { asked: num(v.asked) } : {}),
    ...(str(v.approved_by) ? { approvedBy: str(v.approved_by) } : {}),
    ...(str(v.approved_at) ? { approvedAt: str(v.approved_at) } : {}),
    ...(str(v.updated_at) ? { updatedAt: str(v.updated_at) } : {}),
  };
}

function parseConversation(v: unknown): ConversationSummary | null {
  if (!isObj(v)) return null;
  const id = str(v.conversation_id);
  if (!id) return null;
  return {
    conversationId: id,
    ...(str(v.lead_id) ? { leadId: str(v.lead_id) } : {}),
    ...(str(v.brand) ? { brand: str(v.brand) } : {}),
    ...(str(v.guest_first_name) ? { guestFirstName: str(v.guest_first_name) } : {}),
    ...(str(v.guest_name) ? { guestName: str(v.guest_name) } : {}),
    ...(str(v.stage) ? { stage: str(v.stage) } : {}),
    ...('trip_of_interest' in v ? { tripOfInterest: str(v.trip_of_interest) ?? null } : {}),
    ...(str(v.last_message_at) ? { lastMessageAt: str(v.last_message_at) } : {}),
    ...(v.last_direction === 'inbound' || v.last_direction === 'outbound'
      ? { lastDirection: v.last_direction }
      : {}),
    ...(bool(v.awaiting_reply) !== undefined ? { awaitingReply: bool(v.awaiting_reply) } : {}),
    ...(num(v.waiting_minutes) !== undefined ? { waitingMinutes: num(v.waiting_minutes) } : {}),
    owner: parseOwner(v.owner),
    ...(str(v.crm_url) ? { crmUrl: str(v.crm_url) } : {}),
  };
}

// ---------------------------------------------------------------------------
// wire
// ---------------------------------------------------------------------------

function makeWire(opts: HttpGuidedBoostOpts) {
  return {
    // POST /api/messaging/identify
    async identify(req: IdentifyRequest): Promise<IdentifyResult> {
      const body: Record<string, unknown> = { brand: req.brand, phone: req.phone, text: req.text };
      if (req.profile_name) body.profile_name = req.profile_name;
      if (req.testCase) body.test_case = req.testCase;
      const { data } = await call(opts, 'POST', '/api/messaging/identify', body);
      const o = isObj(data) ? data : {};
      const guest = isObj(o.guest) ? o.guest : {};
      const lead = isObj(o.lead) ? o.lead : {};
      const owner = parseOwner(o.owner);
      const tripInfo = parseTripInfo(o.trip);
      const agents = isObj(o.agents) ? o.agents : {};
      const m = o.matched_by;
      const firstName = str(guest.first_name);
      return {
        gbConversationId: requireStr(o.conversation_id, 'conversation_id'),
        gbPersonId: requireStr(o.person_id, 'person_id'),
        gbLeadId: requireStr(lead.lead_id, 'lead.lead_id'),
        ...(str(o.asOf) ? { asOf: str(o.asOf) } : {}),
        ...(str(o.brand) ? { brand: str(o.brand) } : {}),
        ...('reference' in o ? { reference: str(o.reference) ?? null } : {}),
        matchedBy: m === 'reference' || m === 'phone' || m === 'new' ? m : undefined,
        guest: {
          ...(str(guest.name) ? { name: str(guest.name) } : {}),
          ...(firstName ? { firstName } : {}),
          ...(bool(guest.linked_by_email) !== undefined ? { linkedByEmail: bool(guest.linked_by_email) } : {}),
        },
        lead: {
          leadId: requireStr(lead.lead_id, 'lead.lead_id'),
          ...(str(lead.status) ? { status: str(lead.status) } : {}),
          ...(bool(lead.created) !== undefined ? { created: bool(lead.created) } : {}),
          ...(str(lead.created_at) ? { createdAt: str(lead.created_at) } : {}),
          ...(str(lead.crm_url) ? { crmUrl: str(lead.crm_url) } : {}),
        },
        case: parseCase(o.case),
        routing: parseRouting(o.routing),
        brief: parseBrief(o.brief),
        owner,
        tripInfo,
        agents: {
          ...(bool(agents.active) !== undefined ? { active: bool(agents.active) } : {}),
          ...(str(agents.last_active_at) ? { lastActiveAt: str(agents.last_active_at) } : {}),
          ...(num(agents.window_minutes) !== undefined ? { windowMinutes: num(agents.window_minutes) } : {}),
        },
        // transitional derived fields (existing consumers)
        ...(owner ? { leadOwner: owner.name } : {}),
        ...(tripInfo ? { trip: tripInfo.name } : {}),
        ...(firstName ? { guestFirstName: firstName } : {}),
        agentActiveWithin45Min: bool(agents.active),
      };
    },

    // POST /api/messaging/messages
    async recordInbound(req: RecordInboundRequest): Promise<RecordResult> {
      const { data, status } = await call(opts, 'POST', '/api/messaging/messages', messageBody('inbound', req));
      return parseRecordResult(data, status);
    },

    async recordOutbound(req: RecordOutboundRequest): Promise<RecordResult> {
      const body = messageBody('outbound', req);
      const email = req.agentEmail ?? opts.agentEmail;
      if (email) body.agent_email = email;
      if (req.template) body.template = req.template;
      const { data, status } = await call(opts, 'POST', '/api/messaging/messages', body);
      return parseRecordResult(data, status);
    },

    // POST /api/messaging/message-status; 404 = not recorded yet => retryable
    async updateStatus(req: StatusUpdateRequest): Promise<void> {
      const body: Record<string, unknown> = {
        channel: 'whatsapp',
        provider_message_id: req.providerMessageId,
        status: req.status,
      };
      if (req.at) body.at = req.at;
      if (req.error) body.error = req.error;
      await call(opts, 'POST', '/api/messaging/message-status', body, { retry404: true });
    },

    // GET /api/messaging/agents
    async agentSettings(brand?: string): Promise<AgentSettings> {
      const { data } = await call(opts, 'GET', '/api/messaging/agents');
      const list = isObj(data) && Array.isArray(data.agents)
        ? (data.agents.map(parseGbAgent).filter((a): a is GbAgent => a !== null))
        : [];
      const email = str(pickTelegramAgent(list, brand, 'agent_email')?.agent_email);
      const chat = str(pickTelegramAgent(list, brand, 'chat_id')?.chat_id);
      return {
        agents: list,
        ...(email ? { telegramAgentEmail: email } : {}),
        ...(chat ? { telegramChatId: chat } : {}),
      };
    },

    // GET /api/messaging/activity
    async agentActivity(): Promise<AgentActivity> {
      const { data } = await call(opts, 'GET', '/api/messaging/activity');
      const agents = isObj(data) && isObj(data.agents) ? data.agents : {};
      const active = bool(agents.active) ?? false;
      return {
        active,
        activeWithin45Min: active,
        ...(str(agents.last_active_at) ? { lastActiveAt: str(agents.last_active_at) } : {}),
        ...(num(agents.window_minutes) !== undefined ? { windowMinutes: num(agents.window_minutes) } : {}),
      };
    },

    // POST /api/messaging/agent-link
    async agentLink(req: AgentLinkRequest): Promise<AgentLinkResult> {
      const { data } = await call(opts, 'POST', '/api/messaging/agent-link', {
        phone: req.phone,
        chat_id: req.chatId,
      });
      const o = isObj(data) ? data : {};
      return { linked: bool(o.linked) ?? false, agent: parseGbAgent(o.agent) };
    },

    // POST /api/messaging/relay-messages
    async relayMessage(req: RelayMessageRequest): Promise<RelayMessageResult> {
      const body: Record<string, unknown> = {
        chat_id: req.chatId,
        direction: req.direction,
        provider_message_id: req.providerMessageId,
      };
      if (req.kind) body.kind = req.kind;
      if (req.text !== undefined) body.text = req.text;
      if (req.conversationId) body.conversation_id = req.conversationId;
      if (req.leadId) body.lead_id = req.leadId;
      if (req.sentAt) body.sent_at = req.sentAt;
      const { data } = await call(opts, 'POST', '/api/messaging/relay-messages', body);
      const o = isObj(data) ? data : {};
      return {
        ...(str(o.message_id) ? { messageId: str(o.message_id) } : {}),
        ...(bool(o.created) !== undefined ? { created: bool(o.created) } : {}),
        ...(str(o.agent_email) ? { agentEmail: str(o.agent_email) } : {}),
        recorded: bool(o.recorded) ?? false,
      };
    },

    // POST /api/messaging/claim; 409 is an expected "lost" outcome (not thrown)
    async claim(req: ClaimRequest): Promise<ClaimResult> {
      const body: Record<string, unknown> = {
        conversation_id: req.conversationId,
        agent_email: req.agentEmail,
      };
      if (req.leadId && UUID_RE.test(req.leadId)) body.lead_id = req.leadId;
      if (req.reason) body.reason = req.reason;
      const { data } = await call(opts, 'POST', '/api/messaging/claim', body, { accept: [409] });
      const o = isObj(data) ? data : {};
      const why = o.why;
      return {
        claimed: bool(o.claimed) ?? false,
        ...(str(o.conversation_id) ? { conversationId: str(o.conversation_id) } : {}),
        ...(str(o.lead_id) ? { leadId: str(o.lead_id) } : {}),
        owner: parseOwner(o.owner),
        ...(num(o.also_assigned) !== undefined ? { alsoAssigned: num(o.also_assigned) } : {}),
        ...(bool(o.already) !== undefined ? { already: bool(o.already) } : {}),
        ...(why === 'owned' || why === 'reserved' || why === 'call' || why === 'held' ? { why } : {}),
        ...('taken_from' in o ? { takenFrom: parseTakenFrom(o.taken_from) } : {}),
        ...(bool(o.previous_notified) !== undefined ? { previousNotified: bool(o.previous_notified) } : {}),
        ...(str(o.error) ? { error: str(o.error) } : {}),
      };
    },

    // POST /api/messaging/release; 400/409 thrown, GB `ask` is a 200 with released:false
    async release(req: ReleaseRequest): Promise<ReleaseResult> {
      const body: Record<string, unknown> = {
        conversation_id: req.conversationId,
        agent_email: req.agentEmail,
        note: req.note,
      };
      if (req.guestEmail) body.guest_email = req.guestEmail;
      if (req.toAgentEmail) body.to_agent_email = req.toAgentEmail;
      if (req.unknown) body.unknown = true;
      if (req.leadId && UUID_RE.test(req.leadId)) body.lead_id = req.leadId;
      const { data } = await call(opts, 'POST', '/api/messaging/release', body);
      const o = isObj(data) ? data : {};
      let ask: ReleaseAsk | null = null;
      if (isObj(o.ask) && str(o.ask.question)) {
        const answers = Array.isArray(o.ask.answers)
          ? o.ask.answers.filter(
              (a): a is 'guest_email' | 'to_agent_email' | 'unknown' =>
                a === 'guest_email' || a === 'to_agent_email' || a === 'unknown',
            )
          : [];
        ask = { question: str(o.ask.question)!, answers, agents: parseAgentRefs(o.ask.agents) };
      }
      const to = o.to;
      return {
        released: bool(o.released) ?? false,
        ...(str(o.conversation_id) ? { conversationId: str(o.conversation_id) } : {}),
        ...(str(o.lead_id) ? { leadId: str(o.lead_id) } : {}),
        ...(to === 'owner' || to === 'agent' || to === 'pool' ? { to } : {}),
        owner: parseOwner(o.owner),
        ...(str(o.note) ? { note: str(o.note) } : {}),
        routing: parseRouting(o.routing) ?? null,
        ask,
        ...(str(o.error) ? { error: str(o.error) } : {}),
      };
    },

    // GET /api/messaging/conversations
    async listConversations(q: ListConversationsQuery): Promise<ConversationSummary[]> {
      const params = new URLSearchParams();
      if (q.agentEmail) params.set('agent_email', q.agentEmail);
      if (q.unassigned) params.set('unassigned', '1');
      if (q.awaiting) params.set('awaiting', '1');
      if (q.brand) params.set('brand', q.brand);
      if (q.days !== undefined) params.set('days', String(q.days));
      const qs = params.toString();
      const { data } = await call(opts, 'GET', `/api/messaging/conversations${qs ? `?${qs}` : ''}`);
      const list = isObj(data) && Array.isArray(data.conversations) ? data.conversations : [];
      return list.map(parseConversation).filter((c): c is ConversationSummary => c !== null);
    },

    // POST /api/messaging/link-email
    async linkEmail(req: LinkEmailRequest): Promise<LinkEmailResult> {
      const { data } = await call(opts, 'POST', '/api/messaging/link-email', {
        conversation_id: req.conversationId,
        email: req.email,
      });
      const o = isObj(data) ? data : {};
      return {
        conversationId: str(o.conversation_id) ?? req.conversationId,
        linked: bool(o.linked) ?? false,
        owner: parseOwner(o.owner),
      };
    },

    // GET /api/messaging/trips
    async listTrips(q: ListTripsQuery): Promise<Trip[]> {
      const params = new URLSearchParams({ brand: q.brand });
      if (q.packageCode) params.set('package_code', q.packageCode);
      const { data } = await call(opts, 'GET', `/api/messaging/trips?${params.toString()}`);
      const list = isObj(data) && Array.isArray(data.trips) ? data.trips : [];
      return list.map(parseTrip).filter((t): t is Trip => t !== null);
    },

    // PUT /api/messaging/trips (propose a card draft; approval is the CRM's call)
    async proposeTripCard(req: ProposeTripCardRequest): Promise<{ created: boolean }> {
      const { status } = await call(opts, 'PUT', '/api/messaging/trips', {
        brand: req.brand,
        package_code: req.packageCode,
        card: req.card,
      });
      return { created: status === 201 };
    },

    // GET /api/messaging/knowledge
    async listKnowledge(q: ListKnowledgeQuery): Promise<KnowledgeEntry[]> {
      const params = new URLSearchParams({ brand: q.brand });
      if (q.topic) params.set('topic', q.topic);
      if (q.updatedSince) params.set('updated_since', q.updatedSince);
      const { data } = await call(opts, 'GET', `/api/messaging/knowledge?${params.toString()}`);
      const list = isObj(data) && Array.isArray(data.entries) ? data.entries : [];
      return list.map(parseKnowledge).filter((k): k is KnowledgeEntry => k !== null);
    },

    // POST /api/messaging/knowledge (propose; cannot approve)
    async proposeKnowledge(req: ProposeKnowledgeRequest): Promise<ProposeKnowledgeResult> {
      const body: Record<string, unknown> = {
        brand: req.brand,
        question: req.question,
        source: req.source,
      };
      if (req.answer !== undefined) body.answer = req.answer;
      if (req.topic) body.topic = req.topic;
      if ('reviewOn' in req) body.review_on = req.reviewOn ?? null;
      const { data, status } = await call(opts, 'POST', '/api/messaging/knowledge', body);
      const o = isObj(data) ? data : {};
      return { id: requireStr(o.id, 'id'), created: bool(o.created) ?? status === 201 };
    },

    // POST /api/messaging/knowledge-use
    async knowledgeUse(uses: KnowledgeUse[]): Promise<void> {
      await call(opts, 'POST', '/api/messaging/knowledge-use', {
        uses: uses.map((u) => ({ id: u.id, needed_agent: u.neededAgent })),
      });
    },

    // POST /api/messaging/conversation-facts
    async conversationFacts(req: ConversationFactsRequest): Promise<ConversationFactsResult> {
      const body: Record<string, unknown> = {
        conversation_id: req.conversationId,
        version: req.version,
        at: req.at,
      };
      if (req.leadId) body.lead_id = req.leadId;
      if (req.learned) body.learned = req.learned;
      if (req.contact) body.contact = req.contact;
      if (req.intent) body.intent = req.intent;
      if (req.outcome) body.outcome = req.outcome;
      if (req.assistant) {
        body.assistant = {
          ...(req.assistant.handedToPerson !== undefined ? { handed_to_person: req.assistant.handedToPerson } : {}),
          ...(req.assistant.unanswered ? { unanswered: req.assistant.unanswered } : {}),
        };
      }
      if (req.messages) body.messages = req.messages;
      if (req.summary !== undefined) body.summary = req.summary;
      const { data } = await call(opts, 'POST', '/api/messaging/conversation-facts', body);
      const o = isObj(data) ? data : {};
      return {
        conversationId: str(o.conversation_id) ?? req.conversationId,
        ...(str(o.lead_id) ? { leadId: str(o.lead_id) } : {}),
        changed: bool(o.changed) ?? false,
        ...(num(o.learned) !== undefined ? { learned: num(o.learned) } : {}),
        ...(num(o.questions_logged) !== undefined ? { questionsLogged: num(o.questions_logged) } : {}),
      };
    },
  };
}

export class HttpGuidedBoostClient implements GuidedBoostClient {
  private readonly wire: ReturnType<typeof makeWire>;

  constructor(readonly opts: HttpGuidedBoostOpts) {
    if (!opts.baseUrl || !opts.apiKey) {
      throw new Error('HttpGuidedBoostClient requires baseUrl and apiKey');
    }
    this.wire = makeWire(opts);
  }

  identifyGuest(req: IdentifyRequest): Promise<IdentifyResult> { return this.wire.identify(req); }
  recordInboundMessage(req: RecordInboundRequest): Promise<RecordResult> { return this.wire.recordInbound(req); }
  recordOutboundMessage(req: RecordOutboundRequest): Promise<RecordResult> { return this.wire.recordOutbound(req); }
  updateMessageStatus(req: StatusUpdateRequest): Promise<void> { return this.wire.updateStatus(req); }
  getAgentMessagingSettings(req?: { brand?: string }): Promise<AgentSettings> { return this.wire.agentSettings(req?.brand); }
  getAgentActivity(): Promise<AgentActivity> { return this.wire.agentActivity(); }
  linkAgent(req: AgentLinkRequest): Promise<AgentLinkResult> { return this.wire.agentLink(req); }
  recordRelayMessage(req: RelayMessageRequest): Promise<RelayMessageResult> { return this.wire.relayMessage(req); }
  claimGuest(req: ClaimRequest): Promise<ClaimResult> { return this.wire.claim(req); }
  releaseGuest(req: ReleaseRequest): Promise<ReleaseResult> { return this.wire.release(req); }
  listConversations(req: ListConversationsQuery): Promise<ConversationSummary[]> { return this.wire.listConversations(req); }
  linkEmail(req: LinkEmailRequest): Promise<LinkEmailResult> { return this.wire.linkEmail(req); }
  listTrips(req: ListTripsQuery): Promise<Trip[]> { return this.wire.listTrips(req); }
  proposeTripCard(req: ProposeTripCardRequest): Promise<{ created: boolean }> { return this.wire.proposeTripCard(req); }
  listKnowledge(req: ListKnowledgeQuery): Promise<KnowledgeEntry[]> { return this.wire.listKnowledge(req); }
  proposeKnowledge(req: ProposeKnowledgeRequest): Promise<ProposeKnowledgeResult> { return this.wire.proposeKnowledge(req); }
  recordKnowledgeUse(uses: KnowledgeUse[]): Promise<void> { return this.wire.knowledgeUse(uses); }
  recordConversationFacts(req: ConversationFactsRequest): Promise<ConversationFactsResult> { return this.wire.conversationFacts(req); }
}
