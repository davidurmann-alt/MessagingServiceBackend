import type { FastifyInstance } from 'fastify';
import { inRequestContext } from '../../logging/request-context.js';
import { handleTelegramReply, type TelegramReplyDeps } from '../../usecases/handle-telegram-reply.js';
import { handleAgentSignup, isSignupTrigger, type AgentSignupDeps } from '../../usecases/handle-agent-signup.js';
import type { TelegramProvider } from '../../providers/telegram/provider.js';

export type TelegramWebhookDeps = TelegramReplyDeps & {
  provider: TelegramProvider;
  /** Primary authorized agent chat (back-compat). Always allowed to reply. */
  agentChatId?: string;
  /** Full set of reply-authorized chats (incl. the agent). When set, supersedes agentChatId for the allowlist. */
  replyChatIds?: string[];
  /** Agent sign-up (agent-link). When set, sign-up runs for ANY chat, ahead of the reply allowlist. */
  signup?: AgentSignupDeps;
};

export function telegramWebhookRoutes(deps: TelegramWebhookDeps) {
  // Static bootstrap allowlist: the configured primary agent (agentChatId) plus any explicit
  // TELEGRAM_REPLY_CHAT_IDS. Retained as a DB-INDEPENDENT bootstrap so the primary/configured agents
  // are authorized from first boot — before anyone has linked, and even if the registry is empty or
  // momentarily unavailable. It is a floor, never the ceiling: the registry grants the rest.
  const bootstrap = new Set(
    (deps.replyChatIds ?? (deps.agentChatId ? [deps.agentChatId] : [])).map((id) => String(id)),
  );

  /**
   * May this Telegram chat drive agent commands? Authorized when EITHER it is in the static bootstrap
   * allowlist, OR it maps to an ACTIVE agent in the persisted registry. The only ways a chat reaches
   * the registry are the config backfill (David's explicit setup) and the verified agent-link flow
   * (contact.user_id === from.id + GB linked:true); typing an email, phone or username never does.
   * Fails CLOSED: an unknown chat stays unauthorized, and a registry lookup error does not open it.
   */
  const isAuthorizedChat = async (chatId: string, log: FastifyInstance['log']): Promise<boolean> => {
    if (bootstrap.has(chatId)) return true; // config/back-compat floor; needs no DB
    if (!deps.agents) return false;
    try {
      const agent = await deps.agents.findByChatId(chatId);
      return !!agent?.active; // a deactivated or unmapped chat is not authorized via the registry
    } catch (err) {
      // Registry/DB unavailable: fail closed. The bootstrap floor already passed above and needs no DB,
      // so the configured agent keeps working; only registry-only agents are briefly unauthorized.
      log.error({ err }, 'agent registry lookup failed during reply authorization');
      return false;
    }
  };

  return async function (app: FastifyInstance): Promise<void> {
    app.post('/webhooks/telegram', (req, reply) => inRequestContext(req, async () => {
      const header = req.headers['x-telegram-bot-api-secret-token'];
      if (typeof header !== 'string' || !deps.provider.verifySecret(header)) {
        return reply.code(401).send();
      }
      const inbound = deps.provider.parseUpdate(req.body);
      if (!inbound) return reply.code(200).send();
      // Agent sign-up runs BEFORE the reply allowlist: a new agent is not authorized yet, and sharing a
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
      // Secret proves Telegram sent it, not which chat. Only an authorized chat may drive sends:
      // the static bootstrap allowlist OR an active agent in the registry (how a newly linked agent
      // becomes authorized without an env change or restart).
      if (!(await isAuthorizedChat(String(inbound.chatId), req.log))) {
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
