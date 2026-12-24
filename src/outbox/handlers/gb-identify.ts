import type { ConversationsRepo } from '../../db/conversations.repo.js';
import type { AgentRef, GuidedBoostClient, Routing } from '../../guidedboost/client.js';
import type { OutboxRepo } from '../repo.js';
import type { OutboxHandler } from '../registry.js';
import { firstEmailIn } from './gb-link-email.js';
import type { UnansweredCheckPayload } from './unanswered-check.js';

/**
 * Who gets this message's card. routing.recipients, plus — when the guest is on their trip today
 * (travelling_now, which is ours to judge) — routing.urgent.recipients at once: "Treat every message
 * as urgent" (messaging.md). Urgent goes to the owner, David and Pablo; never every agent. Deduped by
 * email, recipients first.
 */
export function cardRecipients(routing: Routing | undefined): AgentRef[] | null {
  if (!routing) return null;
  const list = routing.travellingNow ? [...routing.recipients, ...routing.urgent.recipients] : routing.recipients;
  const seen = new Set<string>();
  return list.filter((a) => {
    const k = a.agentEmail.trim().toLowerCase();
    if (!k || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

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
    // Persist GB refs and owner-based routing ATOMICALLY so relay_to_telegram never sees "identified"
    // without its routing (never a broadcast). Ownership is sticky until GB re-routes it.
    await deps.conversations.applyIdentify(
      p.conversationId,
      { gbPersonId: r.gbPersonId, gbConversationId: r.gbConversationId, latestGbLeadId: r.gbLeadId },
      {
        ownerEmail: r.owner?.email ?? null,
        ownerName: r.owner?.name ?? null,
        assignmentState: r.owner ? 'assigned' : 'unassigned',
        routingTo: r.routing?.to ?? null,
        routingRecipients: cardRecipients(r.routing),
      },
    );
    // routing.unanswered (cases 4 and 5): if no agent has replied after `after_minutes`, tell the
    // people in `tell` once. Scheduled now, decided then (unanswered-check.ts).
    const unanswered = r.routing?.unanswered;
    if (unanswered && unanswered.tell.length > 0 && unanswered.afterMinutes >= 0) {
      const from = job.createdAt ? new Date(job.createdAt).getTime() : Date.now();
      await deps.outbox.enqueue({
        type: 'unanswered_check',
        idempotencyKey: `unanswered:${p.messageId}`,
        nextAttemptAt: new Date(from + unanswered.afterMinutes * 60_000),
        payload: {
          conversationId: p.conversationId,
          messageId: p.messageId,
          tell: unanswered.tell,
          ...(r.guestFirstName ?? r.guest?.firstName ? { guestFirstName: r.guestFirstName ?? r.guest?.firstName } : {}),
          ...(r.owner?.name ? { ownerName: r.owner.name } : {}),
          ...(r.lead?.crmUrl ? { crmUrl: r.lead.crmUrl } : {}),
        } satisfies UnansweredCheckPayload,
      });
    }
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
