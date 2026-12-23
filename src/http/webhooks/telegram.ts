import type { FastifyInstance } from 'fastify';
import { inRequestContext } from '../../logging/request-context.js';
import { handleTelegramReply, type TelegramReplyDeps } from '../../usecases/handle-telegram-reply.js';
import {
  handleAgentSignup,
  isPrivateChat,
  isSignupTrigger,
  sendSignupPrompt,
  type AgentSignupDeps,
} from '../../usecases/handle-agent-signup.js';
import type { TelegramProvider } from '../../providers/telegram/provider.js';

export type TelegramWebhookDeps = TelegramReplyDeps & {
  provider: TelegramProvider;
  /**
   * Primary admin chat (TELEGRAM_AGENT_CHAT_ID, or the one discovered from Guided Boost). The ONLY chat
   * the environment authorizes: a DB-independent fallback so the primary admin keeps working before
   * the registry is populated or while it is unreachable. Every other chat must be a registered agent.
   */
  agentChatId?: string;
  /**
   * Legacy TELEGRAM_REPLY_CHAT_IDS. No longer authorizes anyone (messaging.md: the agent registry is the
   * authority; agents link themselves via sign-up). Accepted for wiring compatibility only.
   */
  replyChatIds?: string[];
  /** Agent sign-up (agent-link). When set, sign-up runs for ANY chat, ahead of authorization. */
  signup?: AgentSignupDeps;
};

/** Who is this chat? The registry decides; the environment only vouches for the primary admin chat. */
type ChatStanding = 'agent' | 'primary' | 'unregistered' | 'unknown';

export function telegramWebhookRoutes(deps: TelegramWebhookDeps) {
  const primaryChatId = deps.agentChatId ? String(deps.agentChatId) : undefined;

  /**
   * The registry is the authority (messaging.md, "Connecting an agent"): a chat may drive agent
   * commands when it maps to an ACTIVE agent. A chat reaches the registry only through GB's roster sync
   * or the verified agent-link flow (contact.user_id === from.id + GB linked:true); typing an email,
   * phone or username never does. The primary admin chat is the single environment fallback.
   * Fails CLOSED: a registry error never authorizes a non-primary chat ('unknown').
   */
  const standingOf = async (chatId: string, log: FastifyInstance['log']): Promise<ChatStanding> => {
    if (deps.agents) {
      try {
        const agent = await deps.agents.findByChatId(chatId);
        if (agent?.active) return 'agent';
      } catch (err) {
        log.error({ err }, 'agent registry lookup failed during reply authorization');
        return chatId === primaryChatId ? 'primary' : 'unknown';
      }
    }
    if (chatId === primaryChatId) return 'primary';
    return 'unregistered';
  };

  return async function (app: FastifyInstance): Promise<void> {
    app.post('/webhooks/telegram', (req, reply) => inRequestContext(req, async () => {
      const header = req.headers['x-telegram-bot-api-secret-token'];
      if (typeof header !== 'string' || !deps.provider.verifySecret(header)) {
        return reply.code(401).send();
      }
      const inbound = deps.provider.parseUpdate(req.body);
      if (!inbound) return reply.code(200).send();
      // Agent sign-up runs BEFORE authorization: a new agent is not registered yet, and sharing a
      // contact (or /start) is how they become linked. It only ever calls agent-link + replies to them.
      if (deps.signup && isSignupTrigger(inbound)) {
        try {
          await handleAgentSignup(deps.signup, inbound);
        } catch (err) {
          req.log.error({ err }, 'telegram sign-up handling failed');
          return reply.code(500).send();
        }
        return reply.code(200).send();
      }
      // Secret proves Telegram sent it, not which chat. Only a registered agent (or the primary admin
      // chat) may drive sends.
      const standing = await standingOf(String(inbound.chatId), req.log);
      if (standing === 'unknown') {
        // Registry unreachable for a non-primary chat: fail closed, and do not tell what may be a real
        // agent to "sign up" either. (Unchanged behaviour: acknowledged silently.)
        return reply.code(200).send();
      }
      if (standing === 'unregistered') {
        // messaging.md step 1: a chat not in the agent list gets ONE thing only — the share-number button.
        // Nothing about guests, conversations or the roster is revealed. Private chats only (Telegram
        // cannot show a contact keyboard in a group). Best effort: a failed prompt is not redelivered,
        // the person can simply write again.
        if (deps.signup && isPrivateChat(inbound)) {
          try {
            await sendSignupPrompt(deps.signup.telegram, inbound.chatId);
          } catch (err) {
            req.log.warn({ err }, 'telegram sign-up prompt failed');
          }
        }
        return reply.code(200).send();
      }
      try {
        await handleTelegramReply(deps, inbound);
      } catch (err) {
        // 500 -> Telegram redelivers; the outbox idempotency key prevents a double send.
        req.log.error({ err }, 'telegram reply handling failed');
        return reply.code(500).send();
      }
      return reply.code(200).send();
    }));
  };
}
