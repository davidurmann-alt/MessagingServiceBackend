import type { FastifyInstance } from 'fastify';
import { inRequestContext } from '../../logging/request-context.js';
import { handleTelegramReply, type TelegramReplyDeps } from '../../usecases/handle-telegram-reply.js';
import type { TelegramProvider } from '../../providers/telegram/provider.js';

export type TelegramWebhookDeps = TelegramReplyDeps & {
  provider: TelegramProvider;
  /** Primary authorized agent chat (back-compat). Always allowed to reply. */
  agentChatId?: string;
  /** Full set of reply-authorized chats (incl. the agent). When set, supersedes agentChatId for the allowlist. */
  replyChatIds?: string[];
};

export function telegramWebhookRoutes(deps: TelegramWebhookDeps) {
  // Authorized reply set: explicit replyChatIds when provided, else just the single agent chat.
  const authorized = new Set(
    (deps.replyChatIds ?? (deps.agentChatId ? [deps.agentChatId] : [])).map((id) => String(id)),
  );
  return async function (app: FastifyInstance): Promise<void> {
    app.post('/webhooks/telegram', (req, reply) => inRequestContext(req, async () => {
      const header = req.headers['x-telegram-bot-api-secret-token'];
      if (typeof header !== 'string' || !deps.provider.verifySecret(header)) {
        return reply.code(401).send();
      }
      const inbound = deps.provider.parseUpdate(req.body);
      if (!inbound) return reply.code(200).send();
      // Secret proves Telegram sent it, not which chat. Only an authorized chat may drive sends.
      if (!authorized.has(String(inbound.chatId))) {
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
