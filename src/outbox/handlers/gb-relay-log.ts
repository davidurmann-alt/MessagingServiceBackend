import type { GuidedBoostClient, RelayDirection, RelayKind } from '../../guidedboost/client.js';
import type { ConversationsRepo } from '../../db/conversations.repo.js';
import type { Db } from '../../db/client.js';
import type { OutboxHandler } from '../registry.js';
import type { OutboxRepo } from '../repo.js';

/** One bot↔agent line to record in GB's relay log (messaging.md "The relay log"). */
export interface RelayLine {
  chatId: string | number;
  direction: RelayDirection;
  /** Telegram message_id of the line (unique within the chat). */
  messageId: string | number;
  kind: RelayKind;
  text?: string | null;
  /** OUR internal conversation id, when the line is about a guest's chat (mapped to GB's id at run time). */
  conversationId?: string | null;
}

/**
 * Queue one relay-log line. messaging.md: "Send one for EVERY message the bot sends to an agent and
 * every message an agent sends to the bot." The log is "a record, never a gate": this is best-effort —
 * a failure to enqueue is swallowed (and reported to `onError`) so it can never fail or repeat the
 * delivery it describes. Idempotent per (direction, chat, Telegram message id).
 */
export async function enqueueRelayLog(
  outbox: Pick<OutboxRepo, 'enqueue'> | undefined,
  line: RelayLine,
  opts: { exec?: Db; onError?: (err: unknown) => void } = {},
): Promise<void> {
  if (!outbox) return;
  const chatId = String(line.chatId);
  const dir = line.direction === 'to_agent' ? 'to' : 'from';
  try {
    await outbox.enqueue(
      {
        type: 'gb_relay_log',
        idempotencyKey: `relaylog:${dir}:${chatId}:${line.messageId}`,
        payload: {
          chatId,
          direction: line.direction,
          kind: line.kind,
          providerMessageId: String(line.messageId),
          ...(line.text != null ? { text: line.text } : {}),
          ...(line.conversationId ? { conversationId: line.conversationId } : {}),
        } satisfies GbRelayLogPayload,
      },
      opts.exec,
    );
  } catch (err) {
    opts.onError?.(err);
  }
}

export interface GbRelayLogDeps {
  gb: Pick<GuidedBoostClient, 'recordRelayMessage'>;
  /**
   * Resolves the payload's INTERNAL conversation id to the Guided Boost conversation id identify returned.
   * GB rejects any other value with 400 "conversation_id must be the one identify returned".
   */
  conversations: Pick<ConversationsRepo, 'getById'>;
}

type Sender = { send(chatId: number | string, text: string): Promise<{ messageId: number }> };
type ContactSender = { sendContactRequest?(chatId: number | string, text: string): Promise<{ messageId: number }> };

/**
 * Wrap a Telegram sender so every message it delivers is also queued for GB's relay log. Use it for
 * a handler's direct sends (claim/release notices, questions). The delivery result is unchanged and
 * the log is best-effort: it never fails or repeats the send.
 */
export function withRelayLog<T extends Sender & ContactSender>(
  sender: T,
  outbox: Pick<OutboxRepo, 'enqueue'> | undefined,
  ctx: { kind: RelayKind; conversationId?: string | null; onError?: (err: unknown) => void },
): Sender & ContactSender {
  const log = (chatId: number | string, messageId: number, text: string, kind = ctx.kind) =>
    enqueueRelayLog(outbox, { chatId, direction: 'to_agent', messageId, kind, text, conversationId: ctx.conversationId ?? null }, ctx.onError ? { onError: ctx.onError } : {});
  const wrapped: Sender & ContactSender = {
    async send(chatId, text) {
      const r = await sender.send(chatId, text);
      await log(chatId, r.messageId, text);
      return r;
    },
  };
  if (sender.sendContactRequest) {
    const scr = sender.sendContactRequest.bind(sender);
    wrapped.sendContactRequest = async (chatId, text) => {
      const r = await scr(chatId, text);
      await log(chatId, r.messageId, text);
      return r;
    };
  }
  return wrapped;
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
