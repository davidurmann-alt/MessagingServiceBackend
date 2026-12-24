import type { AgentsRepo } from '../db/agents.repo.js';
import type { ConversationsRepo } from '../db/conversations.repo.js';
import type { TelegramRelaysRepo } from '../db/telegram-relays.repo.js';
import type { ConversationSummary, GuidedBoostClient } from '../guidedboost/client.js';
import type { OutboxRepo } from '../outbox/repo.js';
import { resolveReplyingAgentEmail, type AgentEmailResolverDeps } from '../outbox/handlers/resolve-agent-email.js';
import type { TelegramProvider } from '../providers/telegram/provider.js';
import type { TelegramInbound } from '../providers/telegram/types.js';
import { enqueueRelayLog, withRelayLog } from '../outbox/handlers/gb-relay-log.js';

export interface TelegramReplyDeps {
  provider: Pick<TelegramProvider, 'send'>;
  conversationsRepo: ConversationsRepo;
  relaysRepo: TelegramRelaysRepo;
  outboxRepo: OutboxRepo;
  /** Enables the `/mine` command (list the agent's guests). Optional. */
  gb?: Pick<GuidedBoostClient, 'listConversations'>;
  agents?: AgentsRepo;
  agentEmail?: string;
  resolveAgentEmail?: () => Promise<string | undefined>;
  agentChatId?: string;
}

const TAKE_COMMAND = /^\/take\b\s*/i;
const RELEASE_COMMAND = /^\/release\b\s*/i;

type ReleaseHint = { guestEmail: string } | { toAgentEmail: string } | { unknown: true };

/** Map an agent's free-text answer to GB's "whose guest?" question into a placing hint, or null. */
function parseReleaseAnswer(text: string, agents: { agentEmail: string; name: string }[]): ReleaseHint | null {
  const t = text.trim();
  if (/^(unknown|none|no idea|don'?t know|dunno|nobody)$/i.test(t)) return { unknown: true };
  const num = t.match(/^(\d+)$/);
  if (num) {
    const picked = agents[Number(num[1]) - 1];
    if (picked) return { toAgentEmail: picked.agentEmail };
  }
  if (/^\S+@\S+\.\S+$/.test(t)) return { guestEmail: t };
  const byName = agents.find((a) => a.name && a.name.toLowerCase() === t.toLowerCase());
  if (byName) return { toAgentEmail: byName.agentEmail };
  return null;
}

function formatConversationList(convos: ConversationSummary[], opts: { title: string; empty: string; showOwner?: boolean }): string {
  if (convos.length === 0) return opts.empty;
  const lines = convos.slice(0, 20).map((c) => {
    const who = c.guestFirstName || c.guestName || c.conversationId;
    const owner = opts.showOwner && c.owner ? ` — ${c.owner.name}` : '';
    const waiting = c.awaitingReply ? ` — ⏳ waiting${c.waitingMinutes != null ? ` ${c.waitingMinutes}m` : ''}` : '';
    return `• ${who}${c.tripOfInterest ? ` (${c.tripOfInterest})` : ''}${owner}${waiting}`;
  });
  return [`${opts.title} (${convos.length}):`, ...lines].join('\n');
}

/**
 * Handle one message from an authorized agent chat. Every line is recorded in GB's relay log
 * (messaging.md: "every message an agent sends to the bot" and every answer the bot gives): the bot's
 * answers through a logging sender, and the agent's own line afterwards. A reply to a card is logged
 * by the reply path itself (with its conversation); the generic line below shares its idempotency key,
 * so it never duplicates it.
 */
export async function handleTelegramReply(deps: TelegramReplyDeps, msg: TelegramInbound): Promise<void> {
  const text = msg.text?.trim();
  if (!text) return;
  const kind = text.startsWith('/') ? 'command' : msg.replyToMessageId !== undefined ? 'reply' : 'other';
  try {
    await handleAuthorizedLine(
      { ...deps, provider: withRelayLog(deps.provider, deps.outboxRepo, { kind: kind === 'command' ? 'command' : 'notice' }) },
      msg,
      text,
    );
  } finally {
    await enqueueRelayLog(deps.outboxRepo, { chatId: msg.chatId, direction: 'from_agent', messageId: msg.messageId, kind, text });
  }
}

async function handleAuthorizedLine(deps: TelegramReplyDeps, msg: TelegramInbound, text: string): Promise<void> {
  const chat = String(msg.chatId);

  const resolverDeps: AgentEmailResolverDeps = {
    ...(deps.agents ? { agents: deps.agents } : {}),
    ...(deps.agentEmail ? { agentEmail: deps.agentEmail } : {}),
    ...(deps.resolveAgentEmail ? { resolveAgentEmail: deps.resolveAgentEmail } : {}),
    ...(deps.agentChatId ? { agentChatId: deps.agentChatId } : {}),
  };

  // `/mine` — list the agent's own guests (read-only). Needs the GB client.
  if (/^\/mine\b/i.test(text) && deps.gb) {
    const email = await resolveReplyingAgentEmail(resolverDeps, chat);
    if (!email) {
      await deps.provider.send(msg.chatId, "⚠️ Couldn't identify you as an agent — ask an admin to link your chat.");
      return;
    }
    try {
      const convos = await deps.gb.listConversations({ agentEmail: email });
      await deps.provider.send(msg.chatId, formatConversationList(convos, { title: '🗂️ Your guests', empty: '📭 You have no active guests right now.' }));
    } catch {
      await deps.provider.send(msg.chatId, "⚠️ Couldn't fetch your guests right now. Please try again shortly.");
    }
    return;
  }

  // `/unassigned` and `/awaiting` — admin-only conversation views. Gated on the registry's is_admin flag.
  const adminMatch = /^\/(unassigned|awaiting)\b/i.exec(text);
  if (adminMatch && deps.gb && deps.agents) {
    const agent = await deps.agents.findByChatId(chat).catch(() => undefined);
    if (!agent?.active || !agent.isAdmin) {
      await deps.provider.send(msg.chatId, '🔒 That view is for admins only.');
      return;
    }
    const unassigned = adminMatch[1]!.toLowerCase() === 'unassigned';
    try {
      const convos = await deps.gb.listConversations(unassigned ? { unassigned: true } : { awaiting: true });
      await deps.provider.send(
        msg.chatId,
        unassigned
          ? formatConversationList(convos, { title: '🆕 Unassigned guests', empty: '✅ No unassigned guests.', showOwner: false })
          : formatConversationList(convos, { title: '⏳ Awaiting reply', empty: '✅ Nobody is waiting on a reply.', showOwner: true }),
      );
    } catch {
      await deps.provider.send(msg.chatId, "⚠️ Couldn't fetch that list right now. Please try again shortly.");
    }
    return;
  }

  // Route the reply through the claim gate: the agent must OWN the guest before it is forwarded.
  // gb_claim forwards (wa_send_outbound) on a win and tells the agent on a 409 — it never double-sends.
  const enqueue = (conversationId: string, outText: string, opts?: { mode: 'take'; reason: string }) =>
    deps.outboxRepo.enqueue({
      type: 'gb_claim',
      // replyChatId records WHICH authorized chat sent this, so GB claims + attributes the sender correctly.
      payload: {
        conversationId,
        text: outText,
        replyChatId: chat,
        telegramMessageId: String(msg.messageId),
        ...(opts ? { mode: opts.mode, reason: opts.reason } : {}),
      },
      idempotencyKey: `claim:tg:${chat}:${msg.messageId}`,
    });

  // Enqueue a release step (first call has no hint -> GB asks; a follow-up carries the chosen hint).
  const enqueueRelease = (conversationId: string, note: string, hint?: ReleaseHint) =>
    deps.outboxRepo.enqueue({
      type: 'gb_release',
      payload: { conversationId, note, replyChatId: chat, telegramMessageId: String(msg.messageId), ...(hint ?? {}) },
      idempotencyKey: `release:tg:${chat}:${msg.messageId}`,
    });

  // Non-blocking: record the agent's line in GB's relay transcript on its own outbox track.
  const logFromAgent = (conversationId: string, kind: 'reply' | 'command' = 'reply') =>
    enqueueRelayLog(deps.outboxRepo, { chatId: chat, direction: 'from_agent', messageId: msg.messageId, kind, text, conversationId });

  if (msg.replyToMessageId !== undefined) {
    const row = await deps.relaysRepo.findByTelegramMessage(chat, String(msg.replyToMessageId));
    if (!row || !row.conversationId) {
      await deps.provider.send(msg.chatId, "⚠️ Couldn't match that reply to a conversation.");
      return;
    }
    if (row.kind === 'pending_confirm') {
      if (!row.draftText) {
        await deps.provider.send(msg.chatId, "⚠️ Couldn't match that reply to a conversation.");
        return;
      }
      await logFromAgent(row.conversationId);
      await enqueue(row.conversationId, row.draftText);
      return;
    }
    // The agent is answering a release "whose guest is this?" question.
    if (row.kind === 'pending_release') {
      let parsed: { note?: string; agents?: { agentEmail: string; name: string }[] } = {};
      try { parsed = JSON.parse(row.draftText ?? '{}'); } catch { parsed = {}; }
      const agents = Array.isArray(parsed.agents) ? parsed.agents : [];
      const note = typeof parsed.note === 'string' ? parsed.note : '';
      const hint = parseReleaseAnswer(text, agents);
      if (!hint) {
        await deps.provider.send(msg.chatId, 'Please reply with the guest\'s email, a number from the list, or "unknown".');
        return;
      }
      await logFromAgent(row.conversationId);
      await enqueueRelease(row.conversationId, note, hint);
      return;
    }
    // `/take [reason]` on a card — take the guest over from another agent (claim with a reason).
    if (TAKE_COMMAND.test(text)) {
      const reason = text.replace(TAKE_COMMAND, '').trim();
      await logFromAgent(row.conversationId, 'command');
      await enqueue(row.conversationId, text, { mode: 'take', reason });
      return;
    }
    // `/release <note>` on a card — give a guest back who turned out not to be yours. Note required.
    if (RELEASE_COMMAND.test(text)) {
      const note = text.replace(RELEASE_COMMAND, '').trim();
      // Guided Boost requires a note of at least 3 characters (ReleaseInput.note min(3)).
      if (note.length < 3) {
        await deps.provider.send(msg.chatId, 'Add a note (at least 3 characters): /release <why this guest isn\'t yours>');
        return;
      }
      await logFromAgent(row.conversationId, 'command');
      await enqueueRelease(row.conversationId, note); // first call -> GB asks whose guest it is
      return;
    }
    await logFromAgent(row.conversationId);
    await enqueue(row.conversationId, text);
    return;
  }

  // Ambiguous (not a reply to a card): never auto-send, and never suggest a guest. A suggestion would
  // have to pick a conversation, and an unscoped pick can expose another agent's guest (phone, brand).
  // The reply-to-card path above already carries the target; tell the agent to use it. This message
  // deliberately contains no guest, brand or conversation detail.
  await deps.provider.send(msg.chatId, NO_REPLY_TARGET);
}

/** Sent when an agent writes without replying to a card. Contains no guest data by design. */
export const NO_REPLY_TARGET = "Reply to a guest's message card to send a response.";
