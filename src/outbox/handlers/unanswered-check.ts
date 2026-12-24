import type { AgentsRepo } from '../../db/agents.repo.js';
import type { MessagesRepo } from '../../db/messages.repo.js';
import type { AgentRef } from '../../guidedboost/client.js';
import type { OutboxHandler } from '../registry.js';
import type { OutboxRepo } from '../repo.js';
import { enqueueNotices } from './telegram-notify.js';

export interface UnansweredCheckPayload {
  conversationId: string;
  /** The guest's message that may be waiting. */
  messageId: string;
  /** routing.unanswered.tell — the admins to tell (David and Pablo). */
  tell: AgentRef[];
  guestFirstName?: string;
  ownerName?: string;
  crmUrl?: string;
}

export interface UnansweredCheckDeps {
  messages: Pick<MessagesRepo, 'getById' | 'latestAgentReplyAt'>;
  agents: Pick<AgentsRepo, 'findActiveChatIdsByEmails'>;
  outbox: OutboxRepo;
}

/**
 * routing.unanswered (messaging.md "Who is shown a message", cases 4 and 5): "When the guest's
 * message has had no agent's reply after after_minutes, send the people in tell one Telegram line …
 * with the guest's first name, the owner and lead.crm_url. Once per waiting message, not repeated."
 *
 * Scheduled by gb_identify to run `after_minutes` after the message; decides only when it runs:
 * - an agent reply sent after the message -> answered, nothing to do;
 * - otherwise one notice per `tell` recipient with a registered chat.
 * "Not repeated": the notice key is the conversation plus the last agent reply, so several guest
 * messages in the same unanswered stretch produce ONE alert, and a new stretch (after the agent has
 * replied) can alert again. It is a heads-up to the admins, not an invitation to reply in the
 * owner's place, so the line is not a replyable card.
 */
export function makeUnansweredCheck(deps: UnansweredCheckDeps): OutboxHandler {
  return async (job) => {
    const p = job.payload as UnansweredCheckPayload;
    const msg = await deps.messages.getById(p.messageId);
    if (!msg) return; // message gone (pruned): nothing waiting
    const lastReply = await deps.messages.latestAgentReplyAt(p.conversationId);
    if (lastReply && lastReply.getTime() >= new Date(msg.createdAt).getTime()) return; // answered

    const chats = p.tell.length > 0
      ? await deps.agents.findActiveChatIdsByEmails(p.tell.map((a) => a.agentEmail))
      : [];
    if (chats.length === 0) return; // nobody in `tell` is reachable on Telegram yet

    const who = p.guestFirstName || 'A guest';
    const text =
      `⏰ A message from a booked guest (or one close to booking) is unanswered — ${who}` +
      `${p.ownerName ? `, ${p.ownerName}'s guest` : ''}.` +
      `${p.crmUrl ? `\n${p.crmUrl}` : ''}`;
    await enqueueNotices(deps.outbox, chats.map((chatId) => ({ chatId, text })), {
      purpose: 'unanswered_alert',
      keyPrefix: `unanswered:${p.conversationId}:${lastReply ? lastReply.toISOString() : 'none'}`,
      logKind: 'alert',
      conversationId: p.conversationId,
    });
  };
}
