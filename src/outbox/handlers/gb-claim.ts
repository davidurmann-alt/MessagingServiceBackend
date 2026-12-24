import type { ConversationsRepo } from '../../db/conversations.repo.js';
import type { GuidedBoostClient } from '../../guidedboost/client.js';
import type { OutboxHandler } from '../registry.js';
import type { OutboxRepo } from '../repo.js';
import type { TelegramSender } from './relay-to-telegram.js';
import { resolveReplyingAgentEmail, type AgentEmailResolverDeps } from './resolve-agent-email.js';
import type { SignupTelegram } from '../../usecases/handle-agent-signup.js';
import { DeferJobError, incidentOf } from '../errors.js';
import { withRelayLog } from './gb-relay-log.js';
import { enqueueNotices } from './telegram-notify.js';
import type { TelegramRelaysRepo } from '../../db/telegram-relays.repo.js';

export interface GbClaimDeps extends AgentEmailResolverDeps {
  conversations: ConversationsRepo;
  gb: Pick<GuidedBoostClient, 'claimGuest'>;
  outbox: OutboxRepo;
  /**
   * sendContactRequest (the real provider has it) lets an unidentified agent link on the spot via the
   * sign-up button (messaging.md "Connecting an agent"); without it the notice is sent as plain text.
   */
  telegram: TelegramSender & Partial<Pick<SignupTelegram, 'sendContactRequest'>>;
  /**
   * Who else holds this guest's card. On a won claim they are told the guest is taken
   * (messaging.md "When one agent claims, tell the others that the guest is taken").
   */
  relays?: Pick<TelegramRelaysRepo, 'chatsWithCard'>;
  /**
   * How long a reply may wait for Guided Boost (identify still pending, GB unavailable) before we stop
   * and tell the agent it was NOT sent. A reply delivered hours late is worse than an honest "resend".
   */
  maxAgeMs?: number;
  /** Re-check interval while waiting for identify. */
  pendingRetryMs?: number;
  now?: () => Date;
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

const DEFAULT_MAX_AGE_MS = 10 * 60_000;
const DEFAULT_PENDING_RETRY_MS = 15_000;

/**
 * Claim gate (messaging.md §claim: "Send it before relaying the agent's message to the guest, and
 * relay only on 200"). The reply reaches the guest ONLY after a won claim:
 *
 * - 200 (claimed / already) -> record ownership, forward (wa_send_outbound).
 * - 409 (lost)              -> not forwarded; the agent is told who holds the guest.
 * - 403                     -> not forwarded; the agent is told they can't reply to this guest.
 * - agent unidentifiable    -> not forwarded; there is no agent_email to claim with.
 * - identify pending / 404  -> wait (no retry budget used) up to maxAgeMs, then tell the agent.
 * - 5xx / network           -> retry; incident (revoked key) -> pause; both bounded by maxAgeMs.
 *
 * Forwarding reuses the stable `wasend:tg:<chat>:<messageId>` key, so claim + send stay idempotent.
 */
export function makeGbClaim(deps: GbClaimDeps): OutboxHandler {
  const maxAge = deps.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const pendingRetry = deps.pendingRetryMs ?? DEFAULT_PENDING_RETRY_MS;
  const now = deps.now ?? (() => new Date());

  return async (job) => {
    const p = job.payload as GbClaimPayload;
    const isTakeover = p.mode === 'take';
    // Every line this handler sends the agent is also recorded in GB's relay log (record, not gate).
    const telegram = withRelayLog(deps.telegram, deps.outbox, { kind: 'claim', conversationId: p.conversationId });
    const tooOld = () => !!job.createdAt && now().getTime() - new Date(job.createdAt).getTime() > maxAge;
    const notSent = (why: string) =>
      telegram.send(
        p.replyChatId,
        isTakeover ? `⚠️ Takeover not completed — ${why}` : `⚠️ Your reply was NOT sent — ${why} Please send it again.`,
      );

    const convo = await deps.conversations.getById(p.conversationId);
    if (!convo) throw new Error(`gb_claim: conversation ${p.conversationId} not found`);

    // The sequence point of this reply: keeps several replies to one guest in the order written (M6).
    const forward = () =>
      deps.outbox.enqueue({
        type: 'wa_send_outbound',
        payload: {
          conversationId: p.conversationId,
          text: p.text,
          replyChatId: p.replyChatId,
          ...(job.createdAt ? { seqAt: new Date(job.createdAt).toISOString() } : {}),
        },
        idempotencyKey: `wasend:tg:${p.replyChatId}:${p.telegramMessageId}`,
      });

    // Identify hasn't resolved the GB conversation yet, so ownership is unknown and a claim impossible.
    // Wait for it — never forward on a guess.
    if (!convo.gbConversationId) {
      if (tooOld()) {
        await notSent("the guest isn't identified with Guided Boost yet (it may be unavailable).");
        return;
      }
      throw new DeferJobError(pendingRetry, 'gb_claim: gb conversation not resolved yet');
    }

    const agentEmail = await resolveReplyingAgentEmail(deps, p.replyChatId);
    if (!agentEmail) {
      // The primary agent's email may come from GB discovery (no GUIDED_BOOST_AGENT_EMAIL). If GB is
      // briefly unreachable that lookup fails — an outage, not an identity problem — so wait like any
      // other GB outage rather than telling them to "get linked".
      const discoveredPrimary =
        !deps.agentEmail && !!deps.resolveAgentEmail && !!deps.agentChatId && String(p.replyChatId) === String(deps.agentChatId);
      if (discoveredPrimary && !tooOld()) {
        throw new DeferJobError(pendingRetry, 'gb_claim: primary agent email not discoverable yet (Guided Boost unavailable?)');
      }
      // No agent_email means no claim, and no claim means no send. Offer the sign-up flow (share-number
      // button -> agent-link) so the agent can link this chat themselves, instead of "ask an admin".
      const text = isTakeover
        ? "⚠️ Takeover not completed — we couldn't identify you as an agent. Tap the button below to share your number and link this chat, then try again."
        : "⚠️ Your reply was NOT sent — we couldn't identify you as an agent. Tap the button below to share your number and link this chat, then send your reply again.";
      if (telegram.sendContactRequest) {
        try {
          await telegram.sendContactRequest(p.replyChatId, text);
          return;
        } catch (err) {
          // A permanent refusal of the keyboard (e.g. not a private chat) must not lose the notice.
          if (incidentOf(err)) throw err;
        }
      }
      await telegram.send(p.replyChatId, text);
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
      if (incidentOf(err) === undefined && status === 403) {
        await telegram.send(
          p.replyChatId,
          "⚠️ You're not set up to reply to this guest. Ask an admin to add you to the brand.",
        );
        return;
      }
      // 404 "no lead for this conversation: call identify first" — the same wait as identify pending.
      if (status === 404) {
        if (tooOld()) {
          await notSent("Guided Boost doesn't have this guest's enquiry yet.");
          return;
        }
        throw new DeferJobError(pendingRetry, 'gb_claim: GB has no lead for this conversation yet (404)');
      }
      const transient = incidentOf(err) !== undefined || (err as { retryable?: unknown } | null)?.retryable !== false;
      if (transient) {
        if (tooOld()) {
          await notSent('Guided Boost is unavailable, so ownership could not be confirmed.');
          return;
        }
        throw err; // retry (5xx/network) or pause (incident)
      }
      // Any other permanent rejection (400): tell the agent, then dead-letter for operator visibility.
      await notSent('Guided Boost rejected the claim.');
      throw err;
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
      // Tell everyone else who holds this guest's card that it is taken (a fresh claim or takeover only;
      // `already` changed nothing). Durable per-recipient notices; keyed on the job, so a retry of this
      // job never tells anyone twice.
      if (!claim.already && deps.relays) {
        const others = (await deps.relays.chatsWithCard(p.conversationId)).filter((c) => String(c) !== String(p.replyChatId));
        if (others.length > 0) {
          const who = claim.owner?.name ?? claim.owner?.email ?? 'Another agent';
          await enqueueNotices(
            deps.outbox,
            others.map((chatId) => ({ chatId, text: `✅ ${who} has this guest now — no need to reply.` })),
            { purpose: 'claim_taken', keyPrefix: `claim:${job.id}:taken`, conversationId: p.conversationId, logKind: 'claim' },
          );
        }
      }
      if (isTakeover) {
        // A takeover is a command, not a message: confirm to the agent, never forward "/take ..." text.
        const from = claim.takenFrom;
        await telegram.send(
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
    await telegram.send(
      p.replyChatId,
      isTakeover
        ? `🔒 ${who} has this guest and it could not be taken. ${claim.why === 'call' ? 'A booked call must be moved first.' : 'Ask an admin.'}`
        : `🔒 ${who} has this guest — your reply was not sent. Reply with "/take <reason>" to take it over, or ask an admin.`,
    );
  };
}
