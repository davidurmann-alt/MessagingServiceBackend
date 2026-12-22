import type { ConversationsRepo } from '../../db/conversations.repo.js';
import type { GuidedBoostClient } from '../../guidedboost/client.js';
import type { OutboxHandler } from '../registry.js';
import type { OutboxRepo } from '../repo.js';
import type { TelegramSender } from './relay-to-telegram.js';
import { resolveReplyingAgentEmail, type AgentEmailResolverDeps } from './resolve-agent-email.js';

export interface GbClaimDeps extends AgentEmailResolverDeps {
  conversations: ConversationsRepo;
  gb: Pick<GuidedBoostClient, 'claimGuest'>;
  outbox: OutboxRepo;
  telegram: TelegramSender;
}

export interface GbClaimPayload {
  conversationId: string;
  text: string;
  replyChatId: string;
  telegramMessageId: string;
  /** 'reply' (default): claim then forward the reply. 'take': takeover claim with a reason, no forward. */
  mode?: 'reply' | 'take';
  /** The agent's words, sent to GB as the takeover reason. Only for mode 'take'. */
  reason?: string;
}

/**
 * Claim gate: before an agent's reply is forwarded to the guest, the agent must OWN the guest.
 *
 * - claimed (200) -> the reply is forwarded (wa_send_outbound) and ownership is recorded locally.
 * - lost (409)    -> the reply is NOT forwarded; the agent is told who holds the guest.
 * - 403           -> the chat isn't allowed to reply to this guest; not forwarded, the agent is told.
 * - 5xx/network   -> throw so the outbox retries (the reply is never dropped, never double-sent).
 *
 * Forwarding reuses the stable `wasend:tg:<chat>:<messageId>` key, so claim + send stay idempotent.
 */
export function makeGbClaim(deps: GbClaimDeps): OutboxHandler {
  return async (job) => {
    const p = job.payload as GbClaimPayload;
    const convo = await deps.conversations.getById(p.conversationId);
    if (!convo) throw new Error(`gb_claim: conversation ${p.conversationId} not found`);

    const forward = () =>
      deps.outbox.enqueue({
        type: 'wa_send_outbound',
        payload: { conversationId: p.conversationId, text: p.text, replyChatId: p.replyChatId },
        idempotencyKey: `wasend:tg:${p.replyChatId}:${p.telegramMessageId}`,
      });

    // Identify hasn't resolved the GB conversation yet — we can't claim. Retry briefly, then forward
    // best-effort so an agent's reply is never stuck behind a slow identify.
    if (!convo.gbConversationId) {
      if (job.attempts < 3) throw new Error('gb_claim: gb conversation not resolved yet');
      await forward();
      return;
    }

    const isTakeover = p.mode === 'take';
    const agentEmail = await resolveReplyingAgentEmail(deps, p.replyChatId);
    if (!agentEmail) {
      // A takeover must be attributable; an ordinary reply we forward best-effort rather than drop.
      if (isTakeover) {
        await deps.telegram.send(p.replyChatId, "⚠️ Couldn't identify you as an agent — ask an admin to link your chat.");
        return;
      }
      await forward();
      return;
    }

    let claim: Awaited<ReturnType<GuidedBoostClient['claimGuest']>>;
    try {
      claim = await deps.gb.claimGuest({
        conversationId: convo.gbConversationId,
        agentEmail,
        ...(convo.latestGbLeadId ? { leadId: convo.latestGbLeadId } : {}),
        // A reason forces a takeover of another agent's guest. Never sent for an ordinary reply.
        ...(isTakeover ? { reason: p.reason || 'taking this guest' } : {}),
      });
    } catch (err) {
      const status = (err as { status?: number } | null)?.status;
      if (status === 403) {
        await deps.telegram.send(
          p.replyChatId,
          "⚠️ You're not set up to reply to this guest. Ask an admin to add you to the brand.",
        );
        return;
      }
      throw err; // 5xx / network — retry
    }

    if (claim.claimed) {
      // Ownership is now this agent's — persist it so later routing follows the owner.
      if (claim.owner) {
        await deps.conversations.setRouting(p.conversationId, {
          ownerEmail: claim.owner.email,
          ownerName: claim.owner.name,
          assignmentState: 'assigned',
          routingTo: 'owner',
          routingRecipients: [{ agentEmail: claim.owner.email, name: claim.owner.name }],
        });
      }
      if (isTakeover) {
        // A takeover is a command, not a message: confirm to the agent, never forward "/take ..." text.
        const from = claim.takenFrom?.name ?? claim.takenFrom?.email;
        await deps.telegram.send(
          p.replyChatId,
          `✅ You now have this guest${from ? ` (taken from ${from}, who was notified)` : ''}. Reply to their card to message them.`,
        );
        return;
      }
      await forward();
      return;
    }

    // Lost (409): another agent owns the guest. Do NOT forward; tell the replying agent who holds it.
    const who = claim.owner?.name ?? claim.owner?.email ?? 'another agent';
    await deps.telegram.send(
      p.replyChatId,
      isTakeover
        ? `🔒 ${who} has this guest and it could not be taken. ${claim.why === 'call' ? 'A booked call must be moved first.' : 'Ask an admin.'}`
        : `🔒 ${who} has this guest — your reply was not sent. Reply with "/take <reason>" to take it over, or ask an admin.`,
    );
  };
}
