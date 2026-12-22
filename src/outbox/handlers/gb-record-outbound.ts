import type { ConversationsRepo } from '../../db/conversations.repo.js';
import type { MessagesRepo } from '../../db/messages.repo.js';
import type { AgentsRepo } from '../../db/agents.repo.js';
import type { GuidedBoostClient } from '../../guidedboost/client.js';
import type { OutboxHandler } from '../registry.js';
import { resolveReplyingAgentEmail } from './resolve-agent-email.js';

export interface GbRecordOutboundDeps {
  conversations: ConversationsRepo;
  messages: MessagesRepo;
  gb: GuidedBoostClient;
  /**
   * Agent registry (M1). The replying Telegram chat is resolved to a registered agent and attributed
   * with THAT agent's email. Optional: when absent, falls back to the primary-agent behavior below.
   */
  agents?: AgentsRepo;
  /** Explicit override (GUIDED_BOOST_AGENT_EMAIL); wins over discovery. */
  agentEmail?: string;
  /** Lazy discovery from GB (AgentIdentityResolver.getAgentEmail); must not throw. */
  resolveAgentEmail?: () => Promise<string | undefined>;
  /**
   * The primary authorized agent chat (David). Used as the back-compat fallback: when the registry has
   * no entry for the replying chat, only the PRIMARY chat (or an unknown/non-reply flow) is attributed
   * with the override/discovered email; any other chat is recorded anonymously.
   */
  agentChatId?: string;
}

export function makeGbRecordOutbound(deps: GbRecordOutboundDeps): OutboxHandler {
  return async (job) => {
    const p = job.payload as {
      messageId: string;
      outboundKey: string;
      providerMessageId?: string;
      text: string;
      status: string;
      failureReason?: string;
      replyChatId?: string;
    };
    const msg = await deps.messages.getById(p.messageId);
    if (!msg) throw new Error('gb_record_outbound: message not found');
    const convo = await deps.conversations.getById(msg.conversationId);
    // Identify hasn't resolved the GB conversation yet: throw so the outbox retries.
    if (!convo?.gbConversationId) throw new Error('gb_record_outbound: gb conversation not resolved yet');
    // Attribution (M1): resolve the replying Telegram chat to a REGISTERED agent and use that agent's
    // email, so each agent's outbound messages are attributed to their own CRM identity. Shared with the
    // claim gate so a reply is claimed and recorded under the SAME resolved identity.
    const agentEmail = await resolveReplyingAgentEmail(
      { ...(deps.agents ? { agents: deps.agents } : {}), ...(deps.agentEmail ? { agentEmail: deps.agentEmail } : {}), ...(deps.resolveAgentEmail ? { resolveAgentEmail: deps.resolveAgentEmail } : {}), ...(deps.agentChatId ? { agentChatId: deps.agentChatId } : {}) },
      p.replyChatId,
    );
    const r = await deps.gb.recordOutboundMessage({
      conversationId: convo.gbConversationId,
      leadId: convo.latestGbLeadId ?? undefined,
      // GB requires a provider_message_id; a failed/blocked send has none, so use the stable outbound key.
      providerMessageId: p.providerMessageId ?? p.outboundKey,
      text: p.text,
      sentAt: new Date().toISOString(),
      status: p.status,
      agentEmail,
      idempotencyKey: `gbrec-out:${p.outboundKey}`,
    });
    await deps.messages.setGbMessageId(p.messageId, r.gbMessageId);
  };
}
