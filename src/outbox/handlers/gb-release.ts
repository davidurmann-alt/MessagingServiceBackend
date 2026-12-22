import type { ConversationsRepo } from '../../db/conversations.repo.js';
import type { TelegramRelaysRepo } from '../../db/telegram-relays.repo.js';
import type { AgentsRepo } from '../../db/agents.repo.js';
import type { GuidedBoostClient } from '../../guidedboost/client.js';
import type { OutboxHandler } from '../registry.js';
import type { TelegramSender } from './relay-to-telegram.js';
import { resolveReplyingAgentEmail, type AgentEmailResolverDeps } from './resolve-agent-email.js';

export interface GbReleaseDeps extends AgentEmailResolverDeps {
  conversations: ConversationsRepo;
  relays: TelegramRelaysRepo;
  gb: Pick<GuidedBoostClient, 'releaseGuest'>;
  telegram: TelegramSender;
  /** Registry: resolves the released guest's new routing.recipients to their chats. */
  agents: AgentsRepo;
}

export interface GbReleasePayload {
  conversationId: string;
  note: string;
  replyChatId: string;
  telegramMessageId: string;
  /** Exactly one of these on a follow-up answer; none on the first call (which triggers GB's ask). */
  guestEmail?: string;
  toAgentEmail?: string;
  unknown?: boolean;
}

/**
 * Release the current agent's guest back (they realised it is not theirs). Multi-step:
 *
 * - First call carries only the note (no placing hint) -> GB returns an `ask`; we put the question to
 *   the agent on Telegram and store a pending_release so their answer re-calls release with the hint.
 * - A follow-up answer (guest_email / to_agent_email / unknown) -> GB places the guest. On `released`
 *   we clear local ownership and send the handover note to the new routing.recipients.
 * - 400 (no note / bad colleague) and 409 (not the owner / call still booked) are reported to the agent.
 * - 5xx / network -> throw so the outbox retries.
 *
 * This is NOT the hand-back to the assistant (which needs no GB call); it changes ownership in GB.
 */
export function makeGbRelease(deps: GbReleaseDeps): OutboxHandler {
  return async (job) => {
    const p = job.payload as GbReleasePayload;
    const notify = (text: string) => deps.telegram.send(p.replyChatId, text);
    const convo = await deps.conversations.getById(p.conversationId);
    if (!convo) throw new Error(`gb_release: conversation ${p.conversationId} not found`);

    if (!convo.gbConversationId) {
      if (job.attempts < 3) throw new Error('gb_release: gb conversation not resolved yet');
      await notify("⚠️ This guest isn't fully identified yet — try the release again in a moment.");
      return;
    }

    const agentEmail = await resolveReplyingAgentEmail(deps, p.replyChatId);
    if (!agentEmail) {
      await notify("⚠️ Couldn't identify you as an agent — ask an admin to link your chat.");
      return;
    }
    // Only the current owner may release. GB also enforces this (409); the local check gives a clear message.
    if (convo.ownerEmail && convo.ownerEmail !== agentEmail) {
      await notify('🔒 Only the agent who currently has this guest can release them.');
      return;
    }

    let res: Awaited<ReturnType<GuidedBoostClient['releaseGuest']>>;
    try {
      res = await deps.gb.releaseGuest({
        conversationId: convo.gbConversationId,
        agentEmail,
        note: p.note,
        ...(convo.latestGbLeadId ? { leadId: convo.latestGbLeadId } : {}),
        ...(p.guestEmail ? { guestEmail: p.guestEmail } : {}),
        ...(p.toAgentEmail ? { toAgentEmail: p.toAgentEmail } : {}),
        ...(p.unknown ? { unknown: true } : {}),
      });
    } catch (err) {
      const status = (err as { status?: number; body?: { error?: string } } | null)?.status;
      if (status === 400) {
        const why = (err as { body?: { error?: string } }).body?.error;
        await notify(`⚠️ Release not accepted${why ? `: ${why}` : ' — check the note or the colleague you named.'}`);
        return;
      }
      if (status === 409) {
        await notify("🔒 You can't release this guest — you're not the owner, or a booked call must be moved first.");
        return;
      }
      throw err; // 5xx / network — retry
    }

    if (res.released) {
      // Clear/transfer local ownership to match GB's returned owner (owner, agent-held, or pool).
      await deps.conversations.setRouting(p.conversationId, {
        ownerEmail: res.owner?.email ?? null,
        ownerName: res.owner?.name ?? null,
        assignmentState: res.owner ? 'assigned' : 'unassigned',
        routingTo: res.routing?.to ?? null,
        routingRecipients: res.routing?.recipients ?? null,
      });
      const dest =
        res.to === 'owner' ? "Sent to the guest's own agent." :
        res.to === 'agent' ? 'Sent to the colleague you named.' :
        'Back to the team.';
      await notify(`✅ Released. ${dest}`);
      // Hand the note + guest to the new recipients' private chats.
      const recipients = res.routing?.recipients ?? [];
      if (recipients.length > 0) {
        const chats = await deps.agents.findActiveChatIdsByEmails(recipients.map((r) => r.agentEmail));
        for (const chat of chats) {
          await deps.telegram.send(
            chat,
            `🔄 Guest handed to you — ${p.note}\n📞 ${convo.waPhone}\n#conv:${p.conversationId}`,
          );
        }
      }
      return;
    }

    // released:false -> GB needs the agent to place the guest. Put the question to them and loop.
    if (res.ask) {
      const menu = res.ask.agents.map((a, i) => `${i + 1}. ${a.name}`).join('\n');
      const prompt =
        `${res.ask.question}` +
        (menu ? `\n\nColleagues:\n${menu}` : '') +
        `\n\nReply to THIS message with the guest's email, a number above, or "unknown".`;
      const { messageId } = await deps.telegram.send(p.replyChatId, prompt);
      await deps.relays.insertPendingRelease({
        telegramChatId: p.replyChatId,
        telegramMessageId: String(messageId),
        conversationId: p.conversationId,
        note: p.note,
        agents: res.ask.agents,
      });
      return;
    }

    await notify('⚠️ Release could not be completed. Please try again.');
  };
}
