import type { Logger } from 'pino';
import type { AgentsRepo } from '../../db/agents.repo.js';
import { isTelegramApiError } from '../../providers/telegram/errors.js';
import { DeferJobError } from '../errors.js';
import type { ConversationsRepo } from '../../db/conversations.repo.js';
import type { MessagesRepo } from '../../db/messages.repo.js';
import type { TelegramRelaysRepo } from '../../db/telegram-relays.repo.js';
import type { AgentRef } from '../../guidedboost/client.js';
import type { MediaRef } from '../../providers/provider.types.js';
import { formatRelayCard } from '../../usecases/relay-card.js';
import type { OutboxRepo } from '../repo.js';
import type { OutboxHandler } from '../registry.js';

export interface TelegramSender {
  send(chatId: number | string, text: string): Promise<{ messageId: number }>;
  editMessage(chatId: number | string, messageId: number, text: string): Promise<void>;
}

export interface RelayDeps {
  conversations: ConversationsRepo;
  messages: MessagesRepo;
  relays: TelegramRelaysRepo;
  telegram: TelegramSender;
  /** Registry used to resolve routing.recipients (agent emails) to their private Telegram chats. */
  agents: AgentsRepo;
  /**
   * Admin fallback chats. The card goes here ONLY when routing cannot be resolved to any registered
   * recipient chat AND we have either already identified (so routing is genuinely empty) or waited out
   * the retry window. This is the safe fallback that keeps a guest from ever becoming invisible — it is
   * NOT a broadcast to every agent.
   */
  adminFallbackChatIds: string[];
  /**
   * How long a brand-new guest's card waits for identify to resolve routing before the admin fallback.
   * Time-based (not attempt-based): with delivery and Guided Boost in separate lanes, relay retries no
   * longer queue behind GB calls, so an attempt count would expire long before a slow identify returns.
   */
  identifyWaitMs?: number;
  /**
   * Is this message's gb_identify still unfinished? When it has finished without resolving routing
   * (dead-lettered, never enqueued), waiting can't help and the fallback is immediate. Omitted =>
   * assume pending (pure time window).
   */
  identifyPending?: (messageId: string) => Promise<boolean>;
  /** Clock (tests). */
  now?: () => Date;
  /**
   * When this process began relaying. The wait window counts from max(job created, startedAt): time the
   * service was DOWN does not count, so a restart never causes an immediate (premature) fallback.
   */
  startedAt?: Date;
  /** When set, each delivered card is logged to GB's relay transcript (non-blocking, idempotent). */
  outbox?: OutboxRepo;
  logger?: Logger;
}

/** Default identify wait for a brand-new guest's card (RELAY_IDENTIFY_WAIT_MS). */
export const DEFAULT_IDENTIFY_WAIT_MS = 30_000;
/** Re-check interval while waiting. A deferral: it uses no retry attempt. */
export const IDENTIFY_POLL_MS = 2_000;
/**
 * Absolute cap, as a multiple of the window, measured from job creation. Restarts each grant at most
 * one fresh window (see startedAt); this bounds the total so a crash loop can't postpone the fallback
 * forever.
 */
export const IDENTIFY_WAIT_HARD_CAP_FACTOR = 10;

/** De-duplicate while preserving order; drop empties. */
function uniqueChatIds(ids: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    const id = String(raw).trim();
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/**
 * Owner-based routing (identify-first). The card is delivered ONLY to the chats GB routed it to
 * (routing.recipients, resolved via the registry), never broadcast. A known guest (owner/routing
 * already persisted from a prior identify) is routed immediately, even during a GB outage.
 *
 * A brand-new guest (never identified) waits for THIS message's identify, as a deferral that uses no
 * retry attempt, for up to `identifyWaitMs` counted from max(job created, process start), capped at
 * IDENTIFY_WAIT_HARD_CAP_FACTOR × the window from creation. It then falls back to the admin chats so
 * the guest is never invisible. If identify has already finished without routing (dead-lettered or
 * never enqueued), waiting is pointless and the fallback is immediate. Before any fallback the
 * conversation is re-read: an identify that landed in the meantime wins (re-run with its routing).
 */
export function makeRelayToTelegram(deps: RelayDeps): OutboxHandler {
  const windowMs = deps.identifyWaitMs ?? DEFAULT_IDENTIFY_WAIT_MS;
  const now = deps.now ?? (() => new Date());
  const startedAt = deps.startedAt ?? now();

  const resolveChats = async (convo: { routingRecipients: unknown; ownerEmail: string | null }): Promise<string[]> => {
    // recipients take priority; else the sticky owner; else nothing yet.
    const recipients = (convo.routingRecipients as AgentRef[] | null) ?? null;
    if (recipients && recipients.length > 0) {
      return uniqueChatIds(await deps.agents.findActiveChatIdsByEmails(recipients.map((r) => r.agentEmail)));
    }
    if (convo.ownerEmail) return uniqueChatIds(await deps.agents.findActiveChatIdsByEmails([convo.ownerEmail]));
    return [];
  };

  /** Should a not-yet-identified card keep waiting for identify? */
  const shouldWait = async (job: { createdAt?: Date | string | null }, messageId: string): Promise<boolean> => {
    const t = now().getTime();
    const created = job.createdAt ? new Date(job.createdAt).getTime() : t;
    if (t - created >= windowMs * IDENTIFY_WAIT_HARD_CAP_FACTOR) return false; // absolute cap
    if (t - Math.max(created, startedAt.getTime()) >= windowMs) return false; // window elapsed
    // Identify finished without routing (dead-lettered / never enqueued): waiting cannot help.
    if (deps.identifyPending && !(await deps.identifyPending(messageId))) return false;
    return true;
  };

  return async (job) => {
    const { conversationId, messageId } = job.payload as { conversationId: string; messageId: string };
    const convo = await deps.conversations.getById(conversationId);
    const msg = await deps.messages.getById(messageId);
    if (!convo || !msg) throw new Error(`relay: missing conversation or message (${conversationId}/${messageId})`);

    let chatIds = await resolveChats(convo);

    if (chatIds.length === 0) {
      // No resolved recipients. Either identify hasn't run yet (wait) or routing is genuinely empty /
      // no recipient has a registered chat (admin fallback). gb_conversation_id marks identify done.
      if (!convo.gbConversationId) {
        if (await shouldWait(job, messageId)) {
          throw new DeferJobError(IDENTIFY_POLL_MS, 'relay: waiting for identify to resolve routing');
        }
        // About to fall back: re-read. If identify landed meanwhile, its authoritative routing wins —
        // re-run now instead of showing the guest to the admins by a millisecond's race.
        const fresh = await deps.conversations.getById(conversationId);
        if (fresh?.gbConversationId) {
          throw new DeferJobError(0, 'relay: identify resolved just now; re-routing');
        }
        deps.logger?.warn({ event: 'relay_identify_fallback', conversationId }, 'identify unavailable within the wait window; using admin fallback');
      }
      chatIds = uniqueChatIds(deps.adminFallbackChatIds);
      if (chatIds.length === 0) return; // nothing configured; nothing to relay
    }

    const card = formatRelayCard({
      conversationId,
      phone: convo.waPhone,
      text: msg.text,
      media: msg.media as MediaRef | null,
      ...(convo.ownerName ? { leadOwner: convo.ownerName } : {}),
    });

    // Deliver to one chat. Idempotent per (message, chat): a chat that already has the card is skipped,
    // so a retry after a partial fan-out never duplicates a card.
    const deliverTo = async (chatId: string): Promise<void> => {
      if (await deps.relays.findBySourceAndChat(messageId, chatId, 'relay')) return; // already has it
      const { messageId: tgId } = await deps.telegram.send(chatId, card);
      await deps.relays.insert({
        telegramChatId: chatId,
        telegramMessageId: String(tgId),
        conversationId,
        sourceMessageId: messageId,
        kind: 'relay',
      });
      // Non-blocking: record the delivered card in GB's relay transcript on its own outbox track.
      if (deps.outbox) {
        await deps.outbox.enqueue({
          type: 'gb_relay_log',
          idempotencyKey: `relaylog:to:${chatId}:${tgId}`,
          payload: {
            chatId,
            direction: 'to_agent',
            kind: 'card',
            providerMessageId: String(tgId),
            conversationId,
            ...(convo.latestGbLeadId ? { leadId: convo.latestGbLeadId } : {}),
          },
        });
      }
    };

    // Fan out with per-recipient isolation: one recipient failing (blocked the bot, chat gone, a
    // transient error) never stops delivery to the others.
    const fanOut = async (targets: string[]) => {
      const failed: { chatId: string; err: unknown }[] = [];
      let ok = 0;
      for (const chatId of targets) {
        try {
          await deliverTo(chatId);
          ok += 1;
        } catch (err) {
          failed.push({ chatId, err });
        }
      }
      return { ok, failed };
    };

    let { ok, failed } = await fanOut(chatIds);
    const tried = new Set(chatIds);
    for (const f of failed) logFailure(deps, f.chatId, f.err, conversationId);

    // Something is worth retrying: throw so ONLY the failed chats are retried (delivered ones are
    // skipped by the idempotency check above).
    const retryable = failed.filter((f) => !isPermanent(f.err));
    if (retryable.length > 0) throw pickRetryError(retryable.map((f) => f.err));

    // Nobody could receive the card and retrying won't change that. A guest must never become
    // invisible: try the admin fallback chats that weren't already tried.
    if (ok === 0 && failed.length > 0) {
      const fallback = uniqueChatIds(deps.adminFallbackChatIds).filter((c) => !tried.has(c));
      ({ ok, failed } = await fanOut(fallback));
      for (const f of failed) logFailure(deps, f.chatId, f.err, conversationId);
      const fbRetryable = failed.filter((f) => !isPermanent(f.err));
      if (fbRetryable.length > 0) throw pickRetryError(fbRetryable.map((f) => f.err));
      if (ok === 0) {
        // Dead-letter (visible + alerted), never a silent drop.
        throw Object.assign(new Error('relay: card undeliverable to every recipient and admin fallback'), { retryable: false });
      }
    }
  };
}

/** Permanent = Telegram will never accept this send for this chat (or this request). */
function isPermanent(err: unknown): boolean {
  return isTelegramApiError(err) && !err.retryable;
}

/** When several chats failed transiently, surface the most constraining reason to the worker. */
function pickRetryError(errs: unknown[]): unknown {
  const incident = errs.find((e) => isTelegramApiError(e) && e.incident);
  if (incident) return incident;
  let slowest: unknown = errs[0];
  let max = -1;
  for (const e of errs) {
    const ms = isTelegramApiError(e) ? (e.retryAfterMs ?? 0) : 0;
    if (ms > max) { max = ms; slowest = e; }
  }
  return slowest;
}

function logFailure(deps: RelayDeps, chatId: string, err: unknown, conversationId: string): void {
  deps.logger?.warn(
    {
      event: 'relay_recipient_failed',
      chatId,
      conversationId,
      permanent: isPermanent(err),
      ...(isTelegramApiError(err) ? { status: err.status, description: err.description } : { err: err instanceof Error ? err.message : String(err) }),
    },
    'relay card not delivered to one recipient',
  );
}
