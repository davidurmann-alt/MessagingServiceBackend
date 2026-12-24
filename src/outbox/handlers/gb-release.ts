import type { Db } from '../../db/client.js';
import type { OutboxRepo } from '../repo.js';
import { enqueueNotices } from './telegram-notify.js';
import { incidentOf } from '../errors.js';
import type { ConversationsRepo } from '../../db/conversations.repo.js';
import type { TelegramRelaysRepo } from '../../db/telegram-relays.repo.js';
import type { AgentsRepo } from '../../db/agents.repo.js';
import type { GuidedBoostClient } from '../../guidedboost/client.js';
import type { OutboxHandler } from '../registry.js';
import type { TelegramSender } from './relay-to-telegram.js';
import { resolveReplyingAgentEmail, type AgentEmailResolverDeps } from './resolve-agent-email.js';
import { withRelayLog } from './gb-relay-log.js';

export interface GbReleaseDeps extends AgentEmailResolverDeps {
  db: Db;
  outbox: OutboxRepo;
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
    // Every line sent to the agent is also recorded in GB's relay log (record, never a gate).
    const notify = (text: string) =>
      withRelayLog(deps.telegram, deps.outbox, { kind: 'release', conversationId: p.conversationId }).send(p.replyChatId, text);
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
    // Only the current owner may release, and Guided Boost is the authority on who that is (409
    // otherwise). The local owner copy is a cache that can be stale (a claim or CRM change it hasn't
    // seen yet), so it is NOT used to refuse here: that could block the real owner.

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
      // GB also returns 403 "<email> is not an agent" from release (messaging-ownership.server.ts), though
      // messaging.md lists only 400/409. Tell the agent; a key-scope 403 is an incident and pauses instead.
      if (status === 403 && !incidentOf(err)) {
        await notify("⚠️ You're not set up as an agent for this guest's brand, so the release wasn't made. Ask an admin.");
        return;
      }
      if (status === 409) {
        // A retry of a job whose release GB already applied (but whose local commit was lost to a
        // crash) also lands here: the agent is no longer the owner. Say so rather than claim failure.
        await notify(
          job.attempts > 0
            ? '🔒 Guided Boost no longer shows you as this guest\'s owner — the release may already have gone through. Check /mine.'
            : "🔒 You can't release this guest — you're not the owner, or a booked call must be moved first.",
        );
        return;
      }
      throw err; // 5xx / network — retry; an incident (revoked key) pauses the job
    }

    if (res.released) {
      const dest =
        res.to === 'owner' ? "Sent to the guest's own agent." :
        res.to === 'agent' ? 'Sent to the colleague you named.' :
        'Back to the team.';
      const recipients = res.routing?.recipients ?? [];
      const chats = recipients.length > 0
        ? await deps.agents.findActiveChatIdsByEmails(recipients.map((r) => r.agentEmail))
        : [];
      // GB has applied the release. Commit the new routing AND every notice (the releasing agent's
      // confirmation + one handover per recipient) in ONE transaction. From here nothing can make us
      // call release again: a Telegram failure only retries that one notice job.
      await deps.db.transaction(async (tx) => {
        const exec = tx as unknown as Db;
        await deps.conversations.setRouting(p.conversationId, {
          ownerEmail: res.owner?.email ?? null,
          ownerName: res.owner?.name ?? null,
          assignmentState: res.owner ? 'assigned' : 'unassigned',
          routingTo: res.routing?.to ?? null,
          routingRecipients: res.routing?.recipients ?? null,
        }, exec);
        await enqueueNotices(deps.outbox, [{ chatId: p.replyChatId, text: `✅ Released. ${dest}` }],
          { purpose: 'release_confirm', keyPrefix: `release:${job.id}:confirm`, conversationId: p.conversationId, logKind: 'release' }, exec);
        await enqueueNotices(
          deps.outbox,
          chats.map((chatId) => ({
            chatId,
            text: `🔄 Guest handed to you — ${p.note}\n📞 ${convo.waPhone}\n#conv:${p.conversationId}\nReply to this message to answer the guest (that claims them).`,
          })),
          // Replyable (mapped like a card): the recipient claims the guest by answering it — messaging.md
          // release: "They claim it by answering, like any unassigned guest."
          { purpose: 'release_handover', keyPrefix: `release:${job.id}:handover`, conversationId: p.conversationId, replyable: true, logKind: 'release' },
          exec,
        );
      });
      return;
    }

    // released:false -> GB needs the agent to place the guest. Put the question to them and loop.
    if (res.ask) {
      const menu = res.ask.agents.map((a, i) => `${i + 1}. ${a.name}`).join('\n');
      const prompt =
        `${res.ask.question}` +
        (menu ? `\n\nColleagues:\n${menu}` : '') +
        `\n\nReply to THIS message with the guest's email, a number above, or "unknown".`;
      const { messageId } = await withRelayLog(deps.telegram, deps.outbox, { kind: 'question', conversationId: p.conversationId }).send(p.replyChatId, prompt);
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
