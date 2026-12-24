import type { Logger } from 'pino';
import type { Db } from '../../db/client.js';
import type { OutboxRepo } from '../repo.js';
import { enqueueNotices } from './telegram-notify.js';
import type { ConversationsRepo } from '../../db/conversations.repo.js';
import type { AgentsRepo } from '../../db/agents.repo.js';
import type { GuidedBoostClient } from '../../guidedboost/client.js';
import type { OutboxHandler } from '../registry.js';
import type { TelegramSender } from './relay-to-telegram.js';

export interface GbLinkEmailDeps {
  db: Db;
  outbox: OutboxRepo;
  conversations: ConversationsRepo;
  agents: AgentsRepo;
  gb: Pick<GuidedBoostClient, 'linkEmail'>;
  /** Kept for interface compatibility; notices now go through telegram_notify jobs. */
  telegram?: TelegramSender;
  logger?: Logger;
}

export interface GbLinkEmailPayload {
  conversationId: string;
  email: string;
}

/**
 * Link an unrecognised guest to their agent by an address they gave (link-email).
 *
 * Guardrails (contract): an email address is NOT proof of identity — Guided Boost decides whether it
 * links (linked:true/false). We never expose the matched lead, trip or any private data to the guest;
 * on a link we only route the guest to the owning agent and notify THAT agent. A guest who was already
 * owned, or a conversation GB can't place, changes nothing.
 */
export function makeGbLinkEmail(deps: GbLinkEmailDeps): OutboxHandler {
  return async (job) => {
    const p = job.payload as GbLinkEmailPayload;
    const convo = await deps.conversations.getById(p.conversationId);
    if (!convo) throw new Error(`gb_link_email: conversation ${p.conversationId} not found`);
    // Need GB's conversation id; retry until identify has resolved it.
    if (!convo.gbConversationId) {
      if (job.attempts < 3) throw new Error('gb_link_email: gb conversation not resolved yet');
      return; // give up quietly; a later message re-triggers
    }
    // Already owned: nothing to link, and we must not re-route an assigned guest.
    if (convo.ownerEmail) return;

    let res: Awaited<ReturnType<GuidedBoostClient['linkEmail']>>;
    try {
      res = await deps.gb.linkEmail({ conversationId: convo.gbConversationId, email: p.email });
    } catch (err) {
      // 400 = GB rejected the address or conversation id. Predictable and not retryable; this is a
      // best-effort routing hint from guest text, so drop it quietly (no alert, nothing to the guest).
      if ((err as { status?: unknown } | null)?.status === 400) {
        deps.logger?.info({ event: 'link_email_rejected', conversationId: p.conversationId }, 'guided boost rejected link-email; ignored');
        return;
      }
      throw err; // transient -> retry; incident -> pause
    }
    // Not linked, or GB returned no owner: do NOT expose anything, change nothing.
    if (!res.linked || !res.owner) return;

    const owner = res.owner;
    const chats = await deps.agents.findActiveChatIdsByEmails([owner.email]);
    // GB placed the guest with an agent: route future messages to the owner and tell that agent.
    // Routing and the notice commit together; a failed send retries only the notice. (Previously a
    // send failure after the routing write made the retry see "already owned" and drop the notice.)
    await deps.db.transaction(async (tx) => {
      const exec = tx as unknown as Db;
      await deps.conversations.setRouting(p.conversationId, {
        ownerEmail: owner.email,
        ownerName: owner.name,
        assignmentState: 'assigned',
        routingTo: 'owner',
        routingRecipients: [{ agentEmail: owner.email, name: owner.name }],
      }, exec);
      await enqueueNotices(
        deps.outbox,
        chats.map((chatId) => ({ chatId, text: `📩 Guest linked to you by email — ${convo.waPhone}\n#conv:${p.conversationId}` })),
        // Replyable: the owner answers the guest by replying to this line, like a card.
        { purpose: 'link_email', keyPrefix: `linkemail:${job.id}`, conversationId: p.conversationId, replyable: true, logKind: 'notice' },
        exec,
      );
    });
  };
}

/** Extract the first email address from free text, or undefined. Used to spot a guest-supplied address. */
export function firstEmailIn(text: string | null | undefined): string | undefined {
  if (!text) return undefined;
  const m = text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
  return m ? m[0] : undefined;
}
