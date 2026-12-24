import type { Logger } from 'pino';
import type { Db } from '../../db/client.js';
import type { ConversationsRepo } from '../../db/conversations.repo.js';
import type { MessagesRepo } from '../../db/messages.repo.js';
import { isWindowValid } from '../../domain/window.js';
import type { OutboundMessage, SendResult } from '../../providers/provider.types.js';
import type { MetaGraphError } from '../../providers/whatsapp/provider.js';
import type { OutboxHandler } from '../registry.js';
import type { OutboxRepo } from '../repo.js';
import { scrubPii } from '../../logging/sanitize.js';
import type { TelegramSender } from './relay-to-telegram.js';
import { enqueueNotices } from './telegram-notify.js';
import { DeferJobError } from '../errors.js';

export interface WaSender {
  send(msg: OutboundMessage): Promise<SendResult>;
}

export interface WaSendOutboundDeps {
  db: Db;
  conversations: ConversationsRepo;
  messages: MessagesRepo;
  outbox: OutboxRepo;
  whatsapp: WaSender;
  telegram: TelegramSender;
  agentChatId: string;
  logger?: Logger;
  now?: () => Date;
}

const TERMINAL = new Set(['sent', 'delivered', 'read', 'failed']);
const ORDERING_WAIT_MS = 2_000;
export const WINDOW_EXPIRED = 'window_expired_no_template';

export function makeWaSendOutbound(deps: WaSendOutboundDeps): OutboxHandler {
  const now = deps.now ?? (() => new Date());
  return async (job) => {
    const p = job.payload as {
      conversationId: string;
      text: string;
      outboundKey?: string;
      guestFirstName?: string;
      /** Telegram chat that authored this reply; used downstream to attribute the GB sender correctly. */
      replyChatId?: string;
      /** When the originating claim was created: the reply's place in the per-guest order. */
      seqAt?: string;
    };
    const outboundKey = p.outboundKey ?? job.idempotencyKey;
    if (!outboundKey) throw new Error('wa_send_outbound: no outbound key (payload.outboundKey or job idempotencyKey)');

    const row = await deps.messages.insertOutboundIfNew({
      conversationId: p.conversationId,
      outboundKey,
      text: p.text,
      status: 'pending',
    });
    if (TERMINAL.has(row.status)) return; // already handled; never re-send

    // Per-guest ordering: if an earlier reply to this guest (its claim or its send) is still in
    // flight, wait for it. Retries back off independently (and claims may run concurrently when
    // OUTBOX_GB_CONCURRENCY > 1), so without this two quick replies can reach the guest in the wrong
    // order. Waiting does not use up retry budget.
    const seq = p.seqAt ? new Date(p.seqAt) : job.createdAt ? new Date(job.createdAt) : undefined;
    if (seq && !Number.isNaN(seq.getTime()) && (await deps.outbox.hasEarlierUnfinishedOutbound?.(p.conversationId, seq, job.id))) {
      throw new DeferJobError(ORDERING_WAIT_MS, 'wa_send_outbound: waiting for an earlier reply to this guest');
    }

    const convo = await deps.conversations.getById(p.conversationId);
    if (!convo) throw new Error(`wa_send_outbound: conversation ${p.conversationId} not found`);

    const gbBase = {
      messageId: row.id,
      outboundKey,
      brand: convo.brand,
      phone: convo.waPhone,
      gbConversationId: convo.gbConversationId ?? undefined,
      text: p.text,
      replyChatId: p.replyChatId,
    };
    const gbKey = `gbrec-out:${outboundKey}`;

    // Window is evaluated at execution time, not enqueue time.
    if (isWindowValid(convo.lastInboundAt, now())) {
      let providerMessageId: string;
      try {
        ({ providerMessageId } = await deps.whatsapp.send({ to: convo.waPhone, text: p.text }));
      } catch (err) {
        const status = (err as { status?: unknown } | null)?.status;
        // Provider-neutral: Meta attaches `waError` (MetaGraphError), Twilio attaches `sendError`
        // (ProviderSendError). Read whichever is present — Meta's path is byte-for-byte unchanged.
        type StructuredSendError = Partial<MetaGraphError> & {
          code?: number | string;
          provider?: string;
          moreInfo?: string;
        };
        const waError =
          (err as { waError?: StructuredSendError; sendError?: StructuredSendError } | null)?.waError ??
          (err as { sendError?: StructuredSendError } | null)?.sendError;
        // Retryable (rethrow → outbox backoff): transport/non-HTTP errors, 5xx, and the transient
        // 4xx codes 408 (Request Timeout) and 429 (Too Many Requests / rate limit). The existing
        // idempotency protection (outbound_key) makes a retried send safe. Computed before logging
        // only so the log can be tagged; the retry decision itself is unchanged.
        const isNonRetryableClientError =
          typeof status === 'number' && status >= 400 && status <= 499 && status !== 408 && status !== 429;
        // Capture Meta's actual error BEFORE any swallow. scrubPii() strips URLs/token-shaped strings
        // and redacts phone-like PII (incl. separators). The access token, headers, secrets and the
        // message body are never present in waError, so none can be logged.
        const loggable = waError
          ? {
              ...waError,
              ...(typeof waError.message === 'string' ? { message: scrubPii(waError.message) } : {}),
              ...(typeof waError.details === 'string' ? { details: scrubPii(waError.details) } : {}),
            }
          : { status };
        deps.logger?.warn(
          { event: 'whatsapp_send_failed', conversationId: p.conversationId, willRetry: !isNonRetryableClientError, ...loggable },
          'whatsapp outbound send failed',
        );
        if (!isNonRetryableClientError) throw err;
        // Non-retryable client error: record the failed attempt (row + GB record atomically) and stop retrying.
        // Enrich the durable failure reason with Meta's real cause so it survives in the DB + GB record even
        // without log access. The structured `code` is used verbatim (never redacted), and any leading
        // "(#code)" is stripped from the scrubbed message to avoid duplicating it.
        const codeStr = typeof waError?.code === 'number' ? `#${waError.code}` : '';
        const msgStr =
          typeof waError?.message === 'string'
            ? scrubPii(waError.message).replace(/^\(#[^)]*\)\s*/, codeStr ? '' : '$&')
            : '';
        const metaDetail = [codeStr, msgStr].filter(Boolean).join(' ').trim();
        const failureReason = metaDetail
          ? `send_failed_${status}: ${metaDetail}`.slice(0, 280)
          : `send_failed_${status}`;
        // The replying agent must learn the guest did NOT get their reply. The notice is committed with
        // the failed state, so it is neither lost on a crash nor duplicated by a retry.
        const why = metaDetail ? metaDetail.slice(0, 200) : `error ${status}`;
        await deps.db.transaction(async (tx) => {
          const exec = tx as unknown as Db;
          await deps.messages.updateOutbound(row.id, { status: 'failed', failureReason }, exec);
          await deps.outbox.enqueue(
            { type: 'gb_record_outbound', payload: { ...gbBase, status: 'failed', failureReason }, idempotencyKey: gbKey },
            exec,
          );
          await notifyReplier(
            `⛔ Reply not sent to ${guestLabel(p, convo)} — WhatsApp rejected it (${why}). The guest did not receive it.`,
            exec,
          );
        });
        return;
      }
      // Row -> 'sent' (terminal) and the GB record commit atomically, so a retry never re-sends to the guest
      // and the GB record is never lost. Residual: a crash after Meta accepted but before this commit can still
      // re-send (accepted at-least-once external-send limitation).
      await deps.db.transaction(async (tx) => {
        const exec = tx as unknown as Db;
        await deps.messages.updateOutbound(row.id, { status: 'sent', providerMessageId }, exec);
        await deps.outbox.enqueue(
          { type: 'gb_record_outbound', payload: { ...gbBase, providerMessageId, status: 'sent' }, idempotencyKey: gbKey },
          exec,
        );
      });
      return;
    }

    // Expired, no template in Phase 1: block (no provider call), record, and tell the agent who wrote the
    // reply. State, GB record and notice commit atomically: the notice can't be lost or duplicated.
    await deps.db.transaction(async (tx) => {
      const exec = tx as unknown as Db;
      await deps.messages.updateOutbound(row.id, { status: 'failed', failureReason: WINDOW_EXPIRED }, exec);
      await deps.outbox.enqueue(
        { type: 'gb_record_outbound', payload: { ...gbBase, status: 'failed', failureReason: WINDOW_EXPIRED }, idempotencyKey: gbKey },
        exec,
      );
      await notifyReplier(
        `⛔ Reply not sent — the 24-hour WhatsApp window for ${guestLabel(p, convo)} has expired and no approved template is available.`,
        exec,
      );
    });

    /**
     * Notify the agent who AUTHORED this reply (replyChatId). Fall back to the configured primary agent
     * only when the job carries no reply chat (legacy jobs). Never notifies an unrelated agent.
     */
    async function notifyReplier(text: string, exec: Db): Promise<void> {
      const chatId = p.replyChatId || deps.agentChatId;
      if (!chatId) {
        deps.logger?.warn({ event: 'wa_send_failure_unnotified', conversationId: p.conversationId }, 'no chat to notify about an undelivered reply');
        return;
      }
      await enqueueNotices(deps.outbox, [{ chatId, text }], { purpose: 'reply_not_sent', keyPrefix: `wasend:${outboundKey}`, conversationId: p.conversationId, logKind: 'notice' }, exec);
    }
  };
}

function guestLabel(p: { guestFirstName?: string }, convo: { waPhone: string }): string {
  return p.guestFirstName || convo.waPhone;
}
