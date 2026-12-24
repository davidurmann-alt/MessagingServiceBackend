import type { AgentsRepo } from '../db/agents.repo.js';
import type { GuidedBoostClient } from '../guidedboost/client.js';
import type { TelegramInbound } from '../providers/telegram/types.js';
import type { OutboxRepo } from '../outbox/repo.js';
import { enqueueRelayLog } from '../outbox/handlers/gb-relay-log.js';

/** Minimal logger surface (pino and Fastify's base logger both satisfy this). */
type WarnLogger = { warn: (obj: Record<string, unknown>, msg?: string) => void };

/** The Telegram methods sign-up needs. Kept narrow so tests can stub without the full provider. */
export interface SignupTelegram {
  sendContactRequest(chatId: number | string, text: string): Promise<{ messageId: number }>;
  sendRemovingKeyboard(chatId: number | string, text: string): Promise<{ messageId: number }>;
}

export interface AgentSignupDeps {
  telegram: SignupTelegram;
  gb: Pick<GuidedBoostClient, 'linkAgent'>;
  /** Optional local registry cache. On a successful link the agent's chat mapping is upserted here. */
  agents?: AgentsRepo;
  /** Records the linking exchange in GB's relay log once the chat belongs to an agent. */
  outbox?: Pick<OutboxRepo, 'enqueue'>;
  logger?: WarnLogger;
}

const SIGNUP_COMMAND = /^\/(start|signup|link)\b/i;

/** The sign-up prompt (messaging.md "Connecting an agent", step 1): the bot answers with this button only. */
export const SIGNUP_PROMPT =
  '👋 To receive guest messages, share the phone number registered for you in Guided Boost. Tap the button below.';

/** Send the one-time "share my number" keyboard. The only thing an unregistered chat is ever shown. */
export function sendSignupPrompt(telegram: Pick<SignupTelegram, 'sendContactRequest'>, chatId: number | string, text = SIGNUP_PROMPT) {
  return telegram.sendContactRequest(chatId, text);
}

/**
 * True for a one-to-one chat with the bot. Telegram only shows a request_contact keyboard in private
 * chats (a group answers 400), and only there can contact.user_id === from.id vouch for the number.
 * Older updates without chat.type fall back to Telegram's invariant that a private chat id IS the user id.
 */
export function isPrivateChat(inbound: TelegramInbound): boolean {
  if (inbound.chatType !== undefined) return inbound.chatType === 'private';
  return inbound.fromId !== undefined && inbound.fromId === inbound.chatId;
}

/** True when this update is part of the sign-up flow (a contact share, or a /start|/signup|/link command). */
export function isSignupTrigger(inbound: TelegramInbound): boolean {
  if (inbound.contact) return true;
  const text = inbound.text?.trim() ?? '';
  return SIGNUP_COMMAND.test(text);
}

/**
 * Agent sign-up over Telegram. Runs for ANY chat (a new agent is not reply-authorized yet):
 * - a /start|/signup|/link command prompts the agent to share their own number;
 * - a contact share is accepted ONLY when it is the sender's own contact (contact.user_id === from.id),
 *   which is Telegram's vouch that the number belongs to the person pressing the button;
 * - the verified number is sent to Guided Boost (agent-link), the single source of truth for the roster;
 * - on linked:true the chat↔agent mapping is cached locally (collision-safe) for routing.
 *
 * Returns true when the update was handled as sign-up. Never logs the phone number.
 */
export async function handleAgentSignup(deps: AgentSignupDeps, inbound: TelegramInbound): Promise<boolean> {
  const chatId = inbound.chatId;

  if (inbound.contact) {
    const c = inbound.contact;
    // Require the sender's OWN contact. A forwarded/third-party contact has no user_id or a different one.
    if (c.userId === undefined || inbound.fromId === undefined || c.userId !== inbound.fromId) {
      await deps.telegram.sendRemovingKeyboard(
        chatId,
        '⚠️ Please tap the button to share your OWN number. Forwarded contacts cannot be linked.',
      );
      return true;
    }

    let linked: Awaited<ReturnType<GuidedBoostClient['linkAgent']>>;
    try {
      linked = await deps.gb.linkAgent({ phone: c.phoneNumber, chatId: String(chatId) });
    } catch (err) {
      deps.logger?.warn({ event: 'agent_link_failed', chatId, err: (err as Error).message }, 'agent-link call failed');
      await deps.telegram.sendRemovingKeyboard(
        chatId,
        "⚠️ Couldn't verify your number right now. Please try again in a moment.",
      );
      return true;
    }

    if (linked.linked) {
      if (linked.agent && deps.agents) {
        try {
          await deps.agents.upsertFromGb({
            agentEmail: linked.agent.agent_email,
            displayName: linked.agent.name ?? null,
            // GB's chat_id if it echoed one, else the chat that just linked.
            telegramChatId: linked.agent.chat_id || String(chatId),
            brands: linked.agent.brands ?? null,
            active: linked.agent.enabled,
          });
        } catch (err) {
          deps.logger?.warn(
            { event: 'agent_link_cache_failed', chatId, err: (err as Error).message },
            'linked in GB but local registry upsert failed (non-fatal)',
          );
        }
      }
      const who = linked.agent?.name ? ` ${linked.agent.name}` : '';
      const confirmation = `✅ You're linked${who}. Guest messages for your brands will arrive here.`;
      const sent = await deps.telegram.sendRemovingKeyboard(chatId, confirmation);
      // The chat now belongs to an agent, so GB keeps these lines (before linking it would drop them:
      // "a chat that belongs to no agent answers recorded:false"). The number itself is never logged.
      const onError = (err: unknown) =>
        deps.logger?.warn({ event: 'relay_log_enqueue_failed', chatId, err: (err as Error).message }, 'relay log not queued (record only)');
      await enqueueRelayLog(deps.outbox, { chatId, direction: 'from_agent', messageId: inbound.messageId, kind: 'signup', text: '📱 Shared their phone number' }, { onError });
      await enqueueRelayLog(deps.outbox, { chatId, direction: 'to_agent', messageId: sent.messageId, kind: 'signup', text: confirmation }, { onError });
      return true;
    }

    // linked:false — no reason is leaked (GB deliberately withholds it).
    await deps.telegram.sendRemovingKeyboard(
      chatId,
      "❌ That number isn't on the agent roster. Ask an admin to add you in Guided Boost, then try again.",
    );
    return true;
  }

  // A sign-up command: prompt for the contact share.
  await sendSignupPrompt(deps.telegram, chatId);
  return true;
}
