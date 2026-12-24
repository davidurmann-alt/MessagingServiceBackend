import { personKey } from '../domain/person.js';
import { GuidedBoostHttpError } from './client.js';
import type {
  AgentActivity,
  AgentLinkRequest,
  AgentLinkResult,
  AgentSettings,
  ClaimRequest,
  ClaimResult,
  ConversationFactsRequest,
  ConversationFactsResult,
  ConversationSummary,
  GuidedBoostClient,
  IdentifyRequest,
  IdentifyResult,
  KnowledgeEntry,
  KnowledgeUse,
  LinkEmailRequest,
  LinkEmailResult,
  ListConversationsQuery,
  ListKnowledgeQuery,
  ListTripsQuery,
  ProposeKnowledgeRequest,
  ProposeKnowledgeResult,
  ProposeTripCardRequest,
  RecordInboundRequest,
  RecordOutboundRequest,
  RecordResult,
  RelayMessageRequest,
  RelayMessageResult,
  Routing,
  ReleaseRequest,
  ReleaseResult,
  StatusUpdateRequest,
  Trip,
} from './client.js';

export type FakeRecord =
  | { direction: 'inbound'; gbMessageId: string; req: RecordInboundRequest }
  | { direction: 'outbound'; gbMessageId: string; req: RecordOutboundRequest };

/** Deterministic in-memory Guided Boost stand-in for local/dev/test runs. */
export class FakeGuidedBoostClient implements GuidedBoostClient {
  readonly records: FakeRecord[] = [];
  readonly statusUpdates: StatusUpdateRequest[] = [];
  readonly relayLog: RelayMessageRequest[] = [];
  readonly claims: ClaimRequest[] = [];
  readonly releases: ReleaseRequest[] = [];
  readonly linkRequests: AgentLinkRequest[] = [];
  readonly knowledgeProposals: ProposeKnowledgeRequest[] = [];
  readonly knowledgeUses: KnowledgeUse[] = [];
  readonly facts: ConversationFactsRequest[] = [];
  private readonly people = new Map<string, IdentifyResult>();
  private readonly byIdempotencyKey = new Map<string, RecordResult>();
  private readonly relaySeen = new Set<string>();
  private readonly owners = new Map<string, { name: string; email: string }>();
  private readonly emailOwners = new Map<string, { name: string; email: string }>();
  private readonly linkEmailOwners = new Map<string, { name: string; email: string }>();
  private releaseAskAgents: { agentEmail: string; name: string }[] = [];
  private msgSeq = 0;
  /**
   * Tests: shape identify's routing for a conversation (e.g. brand_agents recipients, unanswered,
   * travelling_now). Merged over the deterministic default.
   */
  routingFor?: (ctx: { gbConversationId: string; owner: { name: string; email: string } | null }) => Partial<Routing> | undefined;
  /** Tests: extra identify fields (guest first name, lead crm_url). */
  identifyExtras?: { guestFirstName?: string; crmUrl?: string };

  constructor(
    private readonly agentSettings: AgentSettings = { telegramChatId: undefined },
    private readonly agentActive = false,
  ) {}

  async identifyGuest(req: IdentifyRequest): Promise<IdentifyResult> {
    const key = personKey(req.brand, req.phone);
    let found = this.people.get(key);
    if (!found) {
      const n = this.people.size + 1;
      found = {
        gbPersonId: `gb-person-${n}`,
        gbConversationId: `gb-conv-${n}`,
        gbLeadId: `gb-lead-${n}`,
        owner: null,
      };
      this.people.set(key, found);
    }
    const owner = this.owners.get(found.gbConversationId) ?? null;
    // Deterministic routing: an owned conversation routes to its owner; otherwise to brand_agents
    // (empty here unless a test configures recipients). Mirrors GB's identify.routing shape.
    const base: Routing = owner
      ? { to: 'owner' as const, recipients: [{ agentEmail: owner.email, name: owner.name }], unanswered: null, urgent: { recipients: [] }, travellingNow: false }
      : { to: 'brand_agents' as const, recipients: [], unanswered: null, urgent: { recipients: [] }, travellingNow: false };
    const routing: Routing = { ...base, ...(this.routingFor?.({ gbConversationId: found.gbConversationId, owner }) ?? {}) };
    const extras = this.identifyExtras;
    return {
      ...found,
      owner,
      routing,
      ...(owner ? { leadOwner: owner.name } : {}),
      ...(extras?.guestFirstName ? { guestFirstName: extras.guestFirstName, guest: { firstName: extras.guestFirstName } } : {}),
      ...(extras?.crmUrl ? { lead: { leadId: found.gbLeadId, crmUrl: extras.crmUrl } } : {}),
    };
  }

  async recordInboundMessage(req: RecordInboundRequest): Promise<RecordResult> {
    return this.record(req.idempotencyKey, (gbMessageId) =>
      this.records.push({ direction: 'inbound', gbMessageId, req }));
  }

  async recordOutboundMessage(req: RecordOutboundRequest): Promise<RecordResult> {
    return this.record(req.idempotencyKey, (gbMessageId) =>
      this.records.push({ direction: 'outbound', gbMessageId, req }));
  }

  async updateMessageStatus(req: StatusUpdateRequest): Promise<void> {
    this.statusUpdates.push(req);
  }

  async getAgentMessagingSettings(_req?: { brand?: string }): Promise<AgentSettings> {
    return { ...this.agentSettings };
  }

  async getAgentActivity(_req?: { brand?: string; phone?: string }): Promise<AgentActivity> {
    return { active: this.agentActive, activeWithin45Min: this.agentActive, windowMinutes: 45 };
  }

  async linkAgent(req: AgentLinkRequest): Promise<AgentLinkResult> {
    this.linkRequests.push(req);
    // Default fake policy: link succeeds. Tests that need rejection use a configured subclass or mock.
    return {
      linked: true,
      agent: {
        agent_email: `agent-${req.chatId}@example.test`,
        name: `Agent ${req.chatId}`,
        brands: ['HW'],
        app: 'telegram',
        chat_id: req.chatId,
        enabled: true,
      },
    };
  }

  async recordRelayMessage(req: RelayMessageRequest): Promise<RelayMessageResult> {
    // Mirrors GB: conversation_id, when sent, must be the id identify returned (live 2026-12-23: GB
    // answered 400 to our internal conversation id).
    if (req.conversationId && ![...this.people.values()].some((p) => p.gbConversationId === req.conversationId)) {
      throw new GuidedBoostHttpError(400, 'conversation_id must be the one identify returned', false, {
        error: 'conversation_id must be the one identify returned',
      });
    }
    const key = `${req.chatId}:${req.providerMessageId}`;
    const created = !this.relaySeen.has(key);
    if (created) {
      this.relaySeen.add(key);
      this.relayLog.push(req);
    }
    return { messageId: `relay-${key}`, created, recorded: true, agentEmail: `agent-${req.chatId}@example.test` };
  }

  async claimGuest(req: ClaimRequest): Promise<ClaimResult> {
    this.claims.push(req);
    const existing = this.owners.get(req.conversationId);
    if (existing && existing.email !== req.agentEmail && !req.reason) {
      return { claimed: false, owner: existing, why: 'owned', error: `${existing.name} has this guest.` };
    }
    const owner = { name: req.agentEmail.split('@')[0]!, email: req.agentEmail };
    const already = existing?.email === req.agentEmail;
    this.owners.set(req.conversationId, owner);
    return {
      claimed: true,
      conversationId: req.conversationId,
      ...(req.leadId ? { leadId: req.leadId } : {}),
      owner,
      alsoAssigned: 0,
      ...(already ? { already: true } : {}),
      // Mirrors GB: taken_from is a string naming the previous owner.
      ...(req.reason && existing ? { takenFrom: existing.name, previousNotified: true } : {}),
    };
  }

  async releaseGuest(req: ReleaseRequest): Promise<ReleaseResult> {
    this.releases.push(req);
    // Mirrors GB: "Only the agent who has the guest can make it" — anyone else gets 409.
    const holder = this.owners.get(req.conversationId);
    if (holder && holder.email !== req.agentEmail) {
      throw new GuidedBoostHttpError(409, 'Guided Boost POST /api/messaging/release failed: 409', false, {
        error: 'only the agent who has the guest can release them',
      });
    }
    const hinted = Boolean(req.guestEmail || req.toAgentEmail || req.unknown);
    // No placing hint on the first call: GB asks the agent whose guest this is.
    if (!hinted) {
      return {
        released: false,
        conversationId: req.conversationId,
        to: undefined,
        owner: null,
        routing: null,
        ask: {
          question: 'Whose guest is this? Send the email they enquired with, the colleague they are with, or say unknown.',
          answers: ['guest_email', 'to_agent_email', 'unknown'],
          agents: this.releaseAskAgents,
        },
      };
    }
    this.owners.delete(req.conversationId);
    if (req.toAgentEmail) {
      const name = this.releaseAskAgents.find((a) => a.agentEmail === req.toAgentEmail)?.name ?? req.toAgentEmail;
      return {
        released: true, conversationId: req.conversationId, to: 'agent', owner: null, note: req.note,
        routing: { to: 'owner', recipients: [{ agentEmail: req.toAgentEmail, name }], unanswered: null, urgent: { recipients: [] }, travellingNow: false },
        ask: null,
      };
    }
    if (req.guestEmail) {
      const owner = this.emailOwners.get(req.guestEmail);
      if (!owner) {
        // A guest_email with no agent behind it: GB asks again.
        return {
          released: false, conversationId: req.conversationId, to: undefined, owner: null, routing: null,
          ask: { question: 'That address has no agent behind it. Try another, name the colleague, or say unknown.', answers: ['guest_email', 'to_agent_email', 'unknown'], agents: this.releaseAskAgents },
        };
      }
      this.owners.set(req.conversationId, owner);
      return {
        released: true, conversationId: req.conversationId, to: 'owner', owner, note: req.note,
        routing: { to: 'owner', recipients: [{ agentEmail: owner.email, name: owner.name }], unanswered: null, urgent: { recipients: [] }, travellingNow: false },
        ask: null,
      };
    }
    // unknown: back to the pool (the brand's other agents).
    return {
      released: true, conversationId: req.conversationId, to: 'pool', owner: null, note: req.note,
      routing: { to: 'brand_agents', recipients: this.releaseAskAgents, unanswered: null, urgent: { recipients: [] }, travellingNow: false },
      ask: null,
    };
  }

  /** Test helper: candidate colleagues GB offers in a release `ask`, and routes `pool` releases to. */
  setReleaseAskAgents(agents: { agentEmail: string; name: string }[]): void {
    this.releaseAskAgents = agents;
  }

  /** Test helper: the agent behind a guest_email, so a release with that email resolves to an owner. */
  setGuestEmailOwner(email: string, owner: { name: string; email: string }): void {
    this.emailOwners.set(email, owner);
  }

  async listConversations(_req: ListConversationsQuery): Promise<ConversationSummary[]> {
    return [];
  }

  async linkEmail(req: LinkEmailRequest): Promise<LinkEmailResult> {
    const owner = this.linkEmailOwners.get(req.email);
    return owner
      ? { conversationId: req.conversationId, linked: true, owner }
      : { conversationId: req.conversationId, linked: false, owner: null };
  }

  /** Test helper: an email that GB would link to an agent (otherwise link-email returns linked:false). */
  setLinkEmailOwner(email: string, owner: { name: string; email: string }): void {
    this.linkEmailOwners.set(email, owner);
  }

  async listTrips(_req: ListTripsQuery): Promise<Trip[]> {
    return [];
  }

  async proposeTripCard(_req: ProposeTripCardRequest): Promise<{ created: boolean }> {
    return { created: true };
  }

  async listKnowledge(_req: ListKnowledgeQuery): Promise<KnowledgeEntry[]> {
    return [];
  }

  async proposeKnowledge(req: ProposeKnowledgeRequest): Promise<ProposeKnowledgeResult> {
    this.knowledgeProposals.push(req);
    return { id: `kn-${this.knowledgeProposals.length}`, created: true };
  }

  async recordKnowledgeUse(uses: KnowledgeUse[]): Promise<void> {
    this.knowledgeUses.push(...uses);
  }

  async recordConversationFacts(req: ConversationFactsRequest): Promise<ConversationFactsResult> {
    this.facts.push(req);
    return {
      conversationId: req.conversationId,
      ...(req.leadId ? { leadId: req.leadId } : {}),
      changed: true,
      learned: req.learned ? Object.values(req.learned).filter((v) => v != null).length : 0,
      questionsLogged: req.assistant?.unanswered?.length ?? 0,
    };
  }

  /** Test helper: preset an owner for a conversation so identify/claim reflect it. */
  setOwner(conversationId: string, owner: { name: string; email: string }): void {
    this.owners.set(conversationId, owner);
  }

  private record(idempotencyKey: string | undefined, store: (id: string) => void): RecordResult {
    if (idempotencyKey) {
      const prior = this.byIdempotencyKey.get(idempotencyKey);
      if (prior) return { ...prior, created: false };
    }
    const result: RecordResult = { gbMessageId: `gb-msg-${++this.msgSeq}`, created: true };
    store(result.gbMessageId);
    if (idempotencyKey) this.byIdempotencyKey.set(idempotencyKey, result);
    return { ...result };
  }
}
