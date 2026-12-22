import type { GuidedBoostClient, RelayDirection, RelayKind } from '../../guidedboost/client.js';
import type { OutboxHandler } from '../registry.js';

export interface GbRelayLogDeps {
  gb: Pick<GuidedBoostClient, 'recordRelayMessage'>;
}

/** Payload shape enqueued by the relay/reply paths. */
export interface GbRelayLogPayload {
  chatId: string;
  direction: RelayDirection;
  kind?: RelayKind;
  providerMessageId: string;
  text?: string | null;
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
 */
export function makeGbRelayLog(deps: GbRelayLogDeps): OutboxHandler {
  return async (job) => {
    const p = job.payload as GbRelayLogPayload;
    await deps.gb.recordRelayMessage({
      chatId: p.chatId,
      direction: p.direction,
      providerMessageId: p.providerMessageId,
      ...(p.kind ? { kind: p.kind } : {}),
      ...(p.text != null ? { text: p.text } : {}),
      ...(p.conversationId ? { conversationId: p.conversationId } : {}),
      ...(p.leadId ? { leadId: p.leadId } : {}),
      ...(p.sentAt ? { sentAt: p.sentAt } : {}),
    });
  };
}
