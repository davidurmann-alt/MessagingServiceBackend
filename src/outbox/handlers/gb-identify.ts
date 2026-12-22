import type { ConversationsRepo } from '../../db/conversations.repo.js';
import type { GuidedBoostClient } from '../../guidedboost/client.js';
import type { OutboxRepo } from '../repo.js';
import type { OutboxHandler } from '../registry.js';
import { firstEmailIn } from './gb-link-email.js';

export interface GbIdentifyDeps {
  conversations: ConversationsRepo;
  gb: GuidedBoostClient;
  outbox: OutboxRepo;
}

export function makeGbIdentify(deps: GbIdentifyDeps): OutboxHandler {
  return async (job) => {
    const p = job.payload as {
      conversationId: string;
      messageId: string;
      brand: string;
      phone: string;
      text: string;
      profileName?: string;
      media?: unknown;
    };
    const r = await deps.gb.identifyGuest({
      brand: p.brand,
      phone: p.phone,
      text: p.text === '' ? null : p.text,
      ...(p.profileName ? { profile_name: p.profileName } : {}),
      idempotencyKey: `gbid:${p.messageId}`,
    });
    await deps.conversations.setGbRefs(p.conversationId, {
      gbPersonId: r.gbPersonId,
      gbConversationId: r.gbConversationId,
      latestGbLeadId: r.gbLeadId,
    });
    // Persist owner-based routing so relay_to_telegram targets the right chats (never a broadcast).
    // Ownership is sticky: a later message reuses this until GB re-routes it.
    await deps.conversations.setRouting(p.conversationId, {
      ownerEmail: r.owner?.email ?? null,
      ownerName: r.owner?.name ?? null,
      assignmentState: r.owner ? 'assigned' : 'unassigned',
      routingTo: r.routing?.to ?? null,
      routingRecipients: r.routing?.recipients ?? null,
    });
    await deps.outbox.enqueue({
      type: 'gb_record_inbound',
      idempotencyKey: `gbrec-in:${p.messageId}`,
      payload: { ...p, status: 'received' },
    });
    await deps.outbox.enqueue({
      type: 'telegram_enrich',
      idempotencyKey: `enrich:${p.messageId}`,
      payload: {
        conversationId: p.conversationId,
        messageId: p.messageId,
        leadOwner: r.leadOwner,
        trip: r.trip,
        guestFirstName: r.guestFirstName,
      },
    });
    // Unrecognised guest who supplied an email: try to route them to their agent by that address.
    // GB decides whether it links (an email is not proof of identity); nothing is exposed to the guest.
    if (!r.owner) {
      const email = firstEmailIn(p.text);
      if (email) {
        await deps.outbox.enqueue({
          type: 'gb_link_email',
          idempotencyKey: `linkemail:${p.messageId}`,
          payload: { conversationId: p.conversationId, email },
        });
      }
    }
  };
}
