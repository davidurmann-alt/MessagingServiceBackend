import type { GuidedBoostClient, RelayDirection, RelayKind } from '../../guidedboost/client.js';
import type { ConversationsRepo } from '../../db/conversations.repo.js';
import type { OutboxHandler } from '../registry.js';

export interface GbRelayLogDeps {
  gb: Pick<GuidedBoostClient, 'recordRelayMessage'>;
  /**
   * Resolves the payload's INTERNAL conversation id to the Guided Boost conversation id identify returned.
   * GB rejects any other value with 400 "conversation_id must be the one identify returned".
   */
  conversations: Pick<ConversationsRepo, 'getById'>;
}

/** Payload shape enqueued by the relay/reply paths. */
export interface GbRelayLogPayload {
  chatId: string;
  direction: RelayDirection;
  kind?: RelayKind;
  providerMessageId: string;
  text?: string | null;
  /** OUR internal conversation id (conversations.id). Never sent to GB as-is; mapped at run time. */
  conversationId?: string;
  leadId?: string;
  sentAt?: string;
}

/**
 * Non-blocking relay transcript logger. Records one bot↔agent line in Guided Boost.
 *
 * "A record, never a gate": this runs on its own outbox track, so a GB outage or a permanent
 * rejection only ever retries/dead-letters THIS job — it never blocks the actual card delivery or
 * agent reply, which are separate jobs. Idempotency is enforced both by the enqueue idempotency key
 * and by GB (keyed on the Telegram message id), so retries never double-record.
 *
 * conversation_id: the payload carries our internal id; GB only accepts the id identify returned
 * (`<uuid>:<brand>`). It is resolved HERE, at run time, rather than at enqueue time, so that
 *  - jobs already queued with the internal id (and their retries) send the right value, and
 *  - a card relayed before identify finished (admin fallback) picks up the GB id once identify lands.
 * When the conversation is not identified (or not found), conversation_id is omitted — it is optional,
 * and a line with no conversation is still a valid record. GB only validates it for chats that belong
 * to an agent; unregistered chats answer `recorded:false` before looking at it, which is why the bug
 * only surfaced for a real agent's chat.
 */
export function makeGbRelayLog(deps: GbRelayLogDeps): OutboxHandler {
  return async (job) => {
    const p = job.payload as GbRelayLogPayload;
    const convo = p.conversationId ? await deps.conversations.getById(p.conversationId) : undefined;
    const gbConversationId = convo?.gbConversationId ?? undefined;
    const leadId = p.leadId ?? convo?.latestGbLeadId ?? undefined;
    await deps.gb.recordRelayMessage({
      chatId: p.chatId,
      direction: p.direction,
      providerMessageId: p.providerMessageId,
      ...(p.kind ? { kind: p.kind } : {}),
      ...(p.text != null ? { text: p.text } : {}),
      ...(gbConversationId ? { conversationId: gbConversationId } : {}),
      ...(leadId ? { leadId } : {}),
      ...(p.sentAt ? { sentAt: p.sentAt } : {}),
    });
  };
}
