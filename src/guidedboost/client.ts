import type { MediaRef } from '../providers/provider.types.js';

// DTOs are the internal shapes our code passes; the wire mapping (snake_case etc.)
// lives only in http-client.ts and follows the verified Guided Boost contract (messaging.md).
//
// This file covers the SERVICE-SIDE calls only: the ones the service's X-Lead-API-Key may make.
// CRM-only operations (PUT /agents, PATCH /trips, PATCH /knowledge, GET /conversation, GET /roster)
// are intentionally absent — they are closed to the service key per the contract.

export type GbMessageStatus = 'received' | 'sent' | 'delivered' | 'read' | 'failed';

/** A person on the team, as routing and claim name them. */
export interface AgentRef {
  agentEmail: string;
  name: string;
}

// ---------------------------------------------------------------------------
// identify
// ---------------------------------------------------------------------------

export interface IdentifyRequest {
  brand: string;
  phone: string;
  text: string | null;
  profile_name?: string | null;
  /** Test numbers only: ask GB to answer as case 1..5. Ignored for real numbers. */
  testCase?: 1 | 2 | 3 | 4 | 5;
  idempotencyKey?: string;
}

export type CaseName =
  | 'new'
  | 'known_unclaimed'
  | 'assigned_quiet'
  | 'assigned_live'
  | 'booked';

export type CaseMode = 'converse' | 'take_message';

export interface IdentifyCase {
  number: 1 | 2 | 3 | 4 | 5;
  name: CaseName;
  mode: CaseMode;
}

export type RoutingTo = 'brand_agents' | 'owner' | 'admins';

export interface RoutingUnanswered {
  afterMinutes: number;
  tell: AgentRef[];
}

/** Who is shown a guest's message now, decided by Guided Boost (never by us). */
export interface Routing {
  to: RoutingTo;
  recipients: AgentRef[];
  /** Cases 4 and 5 only, else null. */
  unanswered: RoutingUnanswered | null;
  urgent: { recipients: AgentRef[] };
  travellingNow: boolean;
}

export interface Owner {
  name: string;
  email: string;
}

export interface TripInfo {
  name: string;
  startsOn?: string;
  endsOn?: string;
  state?: 'upcoming' | 'travelling';
}

/** The lead card summary for a recognised guest; null for a new guest or one linked only by email. */
export interface Brief {
  stage?: string;
  enquiries?: number;
  tripOfInterest?: string | null;
  lastContact?: { at: string; kind: string } | null;
  call?: { startsAt: string; agentName: string } | null;
  booking?: TripInfo | null;
}

export interface IdentifyResult {
  // --- stable identifiers (required) ---
  gbPersonId: string;
  gbConversationId: string;
  gbLeadId: string;

  // --- full parsed contract fields ---
  asOf?: string;
  brand?: string;
  reference?: string | null;
  matchedBy?: 'reference' | 'phone' | 'new';
  guest?: { name?: string; firstName?: string; linkedByEmail?: boolean };
  lead?: { leadId: string; status?: string; created?: boolean; createdAt?: string; crmUrl?: string };
  case?: IdentifyCase;
  routing?: Routing;
  brief?: Brief | null;
  owner: Owner | null;
  tripInfo?: TripInfo | null;
  agents?: { active?: boolean; lastActiveAt?: string; windowMinutes?: number };

  // --- transitional derived fields kept so existing handlers compile until the routing stage
  //     migrates them to the structured fields above. Do not add new consumers of these. ---
  /** owner.name ?? owner.email, or undefined when unassigned. */
  leadOwner?: string;
  /** tripInfo.name. */
  trip?: string;
  /** guest.firstName. */
  guestFirstName?: string;
  agentActiveWithin45Min?: boolean;
}

// ---------------------------------------------------------------------------
// messages / message-status
// ---------------------------------------------------------------------------

export interface RecordInboundRequest {
  conversationId: string;
  leadId?: string;
  providerMessageId: string;
  text?: string;
  media?: MediaRef;
  sentAt?: string;
  status: string;
  idempotencyKey?: string;
}

export interface RecordOutboundRequest {
  conversationId: string;
  leadId?: string;
  providerMessageId: string;
  text?: string;
  media?: MediaRef;
  sentAt?: string;
  status: string;
  agentEmail?: string;
  /** The template name, when an outbound reply went out after the 24h window. */
  template?: string;
  idempotencyKey?: string;
}

export interface RecordResult {
  gbMessageId: string;
  /** false when the same provider_message_id was already recorded (200 vs 201). */
  created?: boolean;
}

export interface StatusUpdateRequest {
  providerMessageId: string;
  status: string;
  at?: string;
  error?: string;
  idempotencyKey?: string;
}

// ---------------------------------------------------------------------------
// agents / activity
// ---------------------------------------------------------------------------

export interface GbAgent {
  agent_email: string;
  name: string | null;
  brands: string[];
  app: string;
  chat_id: string;
  enabled: boolean;
  /** true for the people told at once about an urgent message (David and Pablo). */
  urgent?: boolean;
}

export interface AgentSettings {
  agents?: GbAgent[];
  /** agent_email of the chosen Phase-1 telegram agent (enabled, app=telegram). */
  telegramAgentEmail?: string;
  telegramChatId?: string;
  [k: string]: unknown;
}

export interface AgentActivity {
  active: boolean;
  lastActiveAt?: string;
  windowMinutes?: number;
  /** legacy alias retained for existing callers. */
  activeWithin45Min: boolean;
}

// ---------------------------------------------------------------------------
// agent-link (agent sign-up)
// ---------------------------------------------------------------------------

export interface AgentLinkRequest {
  phone: string;
  chatId: string;
}

export interface AgentLinkResult {
  linked: boolean;
  agent: GbAgent | null;
}

// ---------------------------------------------------------------------------
// relay-messages (the relay log)
// ---------------------------------------------------------------------------

export type RelayDirection = 'to_agent' | 'from_agent';
export type RelayKind =
  | 'card'
  | 'guest_message'
  | 'reply'
  | 'claim'
  | 'release'
  | 'notice'
  | 'alert'
  | 'question'
  | 'command'
  | 'signup'
  | 'other';

export interface RelayMessageRequest {
  chatId: string;
  direction: RelayDirection;
  /** Telegram message_id — unique within the chat; the idempotency key. */
  providerMessageId: string;
  kind?: RelayKind;
  text?: string;
  conversationId?: string;
  leadId?: string;
  sentAt?: string;
}

export interface RelayMessageResult {
  messageId?: string;
  created?: boolean;
  agentEmail?: string;
  /** false when the chat belongs to no agent — nothing was kept. */
  recorded: boolean;
}

// ---------------------------------------------------------------------------
// claim / release
// ---------------------------------------------------------------------------

export interface ClaimRequest {
  conversationId: string;
  agentEmail: string;
  leadId?: string;
  /** Only when intentionally taking another agent's guest. Never for an ordinary reply. */
  reason?: string;
  idempotencyKey?: string;
}

export interface ClaimResult {
  claimed: boolean;
  conversationId?: string;
  leadId?: string;
  owner: Owner | null;
  /** The guest's other open enquiries that followed the agent on a win. */
  alsoAssigned?: number;
  /** true when the agent already owned the guest (200, nothing changed). */
  already?: boolean;
  /** On a lost claim (409): why. */
  why?: 'owned' | 'reserved' | 'call' | 'held';
  /**
   * On a takeover: who the guest was taken from, as GB sends it — a string naming the previous owner
   * (GB `ClaimResult.taken_from: string | null`), or null. Whether they were notified follows.
   */
  takenFrom?: string | null;
  previousNotified?: boolean;
  error?: string;
}

export interface ReleaseRequest {
  conversationId: string;
  agentEmail: string;
  note: string;
  /** exactly one of the three placing hints. */
  guestEmail?: string;
  toAgentEmail?: string;
  unknown?: boolean;
  leadId?: string;
}

export interface ReleaseAsk {
  question: string;
  answers: Array<'guest_email' | 'to_agent_email' | 'unknown'>;
  agents: AgentRef[];
}

export interface ReleaseResult {
  released: boolean;
  conversationId?: string;
  leadId?: string;
  to?: 'owner' | 'agent' | 'pool';
  owner?: Owner | null;
  note?: string;
  routing?: Routing | null;
  /** present (released:false) when GB needs the agent to place the guest. */
  ask?: ReleaseAsk | null;
  error?: string;
}

// ---------------------------------------------------------------------------
// conversations (mine / unassigned / awaiting)
// ---------------------------------------------------------------------------

export interface ListConversationsQuery {
  agentEmail?: string;
  unassigned?: boolean;
  awaiting?: boolean;
  brand?: string;
  /** 14 default, 90 max (enforced by GB). */
  days?: number;
}

export interface ConversationSummary {
  conversationId: string;
  leadId?: string;
  brand?: string;
  guestFirstName?: string;
  guestName?: string;
  stage?: string;
  tripOfInterest?: string | null;
  lastMessageAt?: string;
  lastDirection?: 'inbound' | 'outbound';
  awaitingReply?: boolean;
  waitingMinutes?: number;
  owner?: Owner | null;
  crmUrl?: string;
}

// ---------------------------------------------------------------------------
// link-email
// ---------------------------------------------------------------------------

export interface LinkEmailRequest {
  conversationId: string;
  email: string;
}

export interface LinkEmailResult {
  conversationId: string;
  linked: boolean;
  owner: Owner | null;
}

// ---------------------------------------------------------------------------
// trips
// ---------------------------------------------------------------------------

export interface TripDeparture {
  departureId?: string;
  startsOn?: string;
  endsOn?: string;
  publishedPrice?: number;
  currency?: string;
  availability?: 'likely_available' | 'on_request' | 'not_available' | 'unknown';
  fetchedAt?: string;
}

export interface Trip {
  packageCode: string;
  name: string;
  url?: string;
  days?: number;
  country?: string;
  tripType?: string;
  groupSize?: string;
  publishedPrice?: number;
  retired?: boolean;
  packageFetchedAt?: string;
  card?: Record<string, unknown> | null;
  cardVersion?: number;
  cardApprovedAt?: string;
  departures: TripDeparture[];
}

export interface ListTripsQuery {
  brand: string;
  packageCode?: string;
}

export interface ProposeTripCardRequest {
  brand: string;
  packageCode: string;
  card: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// knowledge
// ---------------------------------------------------------------------------

export interface KnowledgeEntry {
  id: string;
  brand: string;
  question: string;
  answer: string | null;
  topic?: string;
  source?: 'guest_email' | 'agent_answer' | 'unanswered' | 'manual';
  status: 'approved' | 'draft' | 'retired' | 'question';
  reviewOn?: string | null;
  reviewDue?: boolean;
  version?: number;
  uses?: number;
  neededAgent?: number;
  asked?: number;
  approvedBy?: string;
  approvedAt?: string;
  updatedAt?: string;
}

export interface ListKnowledgeQuery {
  brand: string;
  topic?: string;
  /** the asOf of the last call: returns only entries changed since (incl. retired/draft). */
  updatedSince?: string;
}

export interface ProposeKnowledgeRequest {
  brand: string;
  question: string;
  answer?: string;
  topic?: string;
  source: 'guest_email' | 'agent_answer' | 'unanswered' | 'manual';
  reviewOn?: string | null;
}

export interface ProposeKnowledgeResult {
  id: string;
  created: boolean;
}

export interface KnowledgeUse {
  id: string;
  neededAgent: boolean;
}

// ---------------------------------------------------------------------------
// conversation-facts
// ---------------------------------------------------------------------------

export interface ConversationFactsRequest {
  conversationId: string;
  leadId?: string;
  version: number;
  at: string;
  learned?: Record<string, string | null>;
  contact?: { name?: string | null; email?: string | null };
  intent?: Record<string, unknown>;
  outcome?: Record<string, unknown>;
  assistant?: { handedToPerson?: boolean; unanswered?: string[] };
  messages?: { inbound?: number; outbound?: number };
  summary?: string;
}

export interface ConversationFactsResult {
  conversationId: string;
  leadId?: string;
  changed: boolean;
  learned?: number;
  questionsLogged?: number;
}

// ---------------------------------------------------------------------------
// Client surface (service-side only)
// ---------------------------------------------------------------------------

export interface GuidedBoostClient {
  // transport / recording
  identifyGuest(req: IdentifyRequest): Promise<IdentifyResult>;
  recordInboundMessage(req: RecordInboundRequest): Promise<RecordResult>;
  recordOutboundMessage(req: RecordOutboundRequest): Promise<RecordResult>;
  updateMessageStatus(req: StatusUpdateRequest): Promise<void>;
  getAgentMessagingSettings(req?: { brand?: string }): Promise<AgentSettings>;
  getAgentActivity(req?: { brand?: string; phone?: string }): Promise<AgentActivity>;

  // agent sign-up
  linkAgent(req: AgentLinkRequest): Promise<AgentLinkResult>;

  // relay log
  recordRelayMessage(req: RelayMessageRequest): Promise<RelayMessageResult>;

  // ownership
  claimGuest(req: ClaimRequest): Promise<ClaimResult>;
  releaseGuest(req: ReleaseRequest): Promise<ReleaseResult>;
  listConversations(req: ListConversationsQuery): Promise<ConversationSummary[]>;
  linkEmail(req: LinkEmailRequest): Promise<LinkEmailResult>;

  // assistant data (callable; behavioral consumer is the separate assistant component)
  listTrips(req: ListTripsQuery): Promise<Trip[]>;
  proposeTripCard(req: ProposeTripCardRequest): Promise<{ created: boolean }>;
  listKnowledge(req: ListKnowledgeQuery): Promise<KnowledgeEntry[]>;
  proposeKnowledge(req: ProposeKnowledgeRequest): Promise<ProposeKnowledgeResult>;
  recordKnowledgeUse(uses: KnowledgeUse[]): Promise<void>;
  recordConversationFacts(req: ConversationFactsRequest): Promise<ConversationFactsResult>;
}

/** Thrown by the HTTP client on a non-2xx (or transport failure). `retryable` drives outbox retry. */
export class GuidedBoostHttpError extends Error {
  constructor(
    readonly status: number | undefined,
    message: string,
    readonly retryable: boolean,
    /** Parsed `{ error, fields, ... }` body when present, for callers that branch on 404/409 etc. */
    readonly body?: Record<string, unknown>,
    /**
     * Set when the failure is about the SERVICE's access to GB (rejected key, key not scoped for the
     * call, GB not configured or not migrated), not about this one request. Every job would fail the
     * same way, so the outbox pauses instead of dead-lettering (see outbox/errors.ts).
     */
    readonly incident?: 'guided_boost_auth' | 'guided_boost_scope' | 'guided_boost_unavailable',
  ) {
    super(message);
    this.name = 'GuidedBoostHttpError';
  }
}
