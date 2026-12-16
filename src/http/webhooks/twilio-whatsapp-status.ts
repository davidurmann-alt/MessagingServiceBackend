import type { FastifyInstance } from 'fastify';
import { inRequestContext } from '../../logging/request-context.js';
import type { Db } from '../../db/client.js';
import type { InboundEventsRepo } from '../../db/inbound-events.repo.js';
import type { OutboxRepo } from '../../outbox/repo.js';
import type { TwilioWhatsAppProvider } from '../../providers/whatsapp-twilio/provider.js';
import type { TwilioParams } from '../../providers/whatsapp-twilio/parse.js';
import { mapTwilioStatus } from '../../providers/whatsapp-twilio/status.js';

export interface TwilioWhatsAppStatusWebhookDeps {
  db: Db;
  /** Reused only for X-Twilio-Signature validation (same auth token as inbound). */
  provider: TwilioWhatsAppProvider;
  inboundEventsRepo: InboundEventsRepo;
  outboxRepo: OutboxRepo;
  /** External origin Twilio signed against (trusted config, not proxy headers). */
  publicBaseUrl: string;
}

/**
 * Twilio WhatsApp delivery status callback. Validates X-Twilio-Signature, maps the Twilio status to
 * the internal vocabulary, and feeds the EXISTING status pipeline (handle_whatsapp_status →
 * gb_update_status) via the outbox. Duplicate callbacks are deduped on the inbound_events event key,
 * so a redelivered status never double-updates. Does not touch the Meta webhook or the inbound route.
 */
export function twilioWhatsappStatusRoutes(deps: TwilioWhatsAppStatusWebhookDeps) {
  const base = deps.publicBaseUrl.replace(/\/+$/, '');
  return async function (app: FastifyInstance): Promise<void> {
    app.addContentTypeParser(
      'application/x-www-form-urlencoded',
      { parseAs: 'string' },
      (_req, body, done) => {
        try {
          const params: TwilioParams = {};
          for (const [k, v] of new URLSearchParams(body as string)) params[k] = v;
          done(null, params);
        } catch (err) {
          (err as { statusCode?: number }).statusCode = 400;
          done(err as Error);
        }
      },
    );

    app.post('/webhooks/twilio/whatsapp/status', (req, reply) => inRequestContext(req, async () => {
      const params = (req.body ?? {}) as TwilioParams;
      const signature = req.headers['x-twilio-signature'];
      const url = `${base}${req.url}`;
      if (!deps.provider.verifySignature(url, typeof signature === 'string' ? signature : undefined, params)) {
        return reply.code(403).send();
      }

      const sid = params.MessageSid?.trim();
      // Twilio sends MessageStatus for WhatsApp; SmsStatus mirrors it on some callbacks.
      const mapped = mapTwilioStatus(params.MessageStatus ?? params.SmsStatus);
      if (!sid || !mapped) {
        // Signature-verified but nothing actionable (missing sid, or a status we don't track): ack.
        return reply.code(204).send();
      }

      // Same key shape the Meta status path uses, so dedup is consistent and forward-only.
      const eventKey = `status:${sid}:${mapped}`;
      try {
        await deps.db.transaction(async (tx) => {
          const exec = tx as unknown as Db;
          const { inserted } = await deps.inboundEventsRepo.insertIfNew(
            {
              eventKey,
              provider: 'whatsapp',
              providerMessageId: sid,
              kind: 'status',
              payload: { providerMessageId: sid, status: mapped },
              rawPost: params,
            },
            exec,
          );
          // Duplicate status callback (same sid+status): already recorded, enqueue nothing.
          if (!inserted) return;
          await deps.outboxRepo.enqueue(
            {
              type: 'handle_whatsapp_status',
              payload: { status: { providerMessageId: sid, status: mapped } },
              idempotencyKey: eventKey,
            },
            exec,
          );
        });
      } catch (err) {
        // Transient failure: 500 so Twilio redelivers; dedup makes the retry safe.
        req.log.error({ err }, 'twilio status callback handling failed');
        return reply.code(500).send();
      }
      return reply.code(204).send();
    }));
  };
}
