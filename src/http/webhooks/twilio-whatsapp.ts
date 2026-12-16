import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { inRequestContext } from '../../logging/request-context.js';
import type { Db } from '../../db/client.js';
import type { InboundEventsRepo } from '../../db/inbound-events.repo.js';
import type { OutboxRepo } from '../../outbox/repo.js';
import type { TwilioWhatsAppProvider } from '../../providers/whatsapp-twilio/provider.js';
import type { TwilioParams } from '../../providers/whatsapp-twilio/parse.js';

export interface TwilioWhatsAppWebhookDeps {
  db: Db;
  provider: TwilioWhatsAppProvider;
  inboundEventsRepo: InboundEventsRepo;
  outboxRepo: OutboxRepo;
  /**
   * The external origin Twilio signed against (scheme + host, no trailing slash), from trusted
   * configuration. Render terminates TLS and forwards over HTTP, so forwarded headers are NOT
   * trusted to reconstruct the URL; this value is.
   */
  publicBaseUrl: string;
  /**
   * Whether Twilio is the selected inbound provider. When false, the route still registers and still
   * validates X-Twilio-Signature (bad/missing signatures are still rejected), but a valid request is
   * quiet-acked with empty TwiML (200) WITHOUT creating any inbound event, message, or outbox job.
   * Defaults to true (unchanged behavior when unset).
   */
  active?: boolean;
}

// Minimal valid TwiML telling Twilio the callback succeeded with no reply message.
const EMPTY_TWIML = '<?xml version="1.0" encoding="UTF-8"?><Response></Response>';

export function twilioWhatsappWebhookRoutes(deps: TwilioWhatsAppWebhookDeps) {
  const base = deps.publicBaseUrl.replace(/\/+$/, '');
  return async function (app: FastifyInstance): Promise<void> {
    // Twilio posts application/x-www-form-urlencoded. Parse into a flat param object (what the SDK's
    // signature validator and our normalizer both expect). Encapsulated to this plugin's routes.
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

    app.post('/webhooks/twilio/whatsapp', (req, reply) => inRequestContext(req, async () => {
      const params = (req.body ?? {}) as TwilioParams;
      const signature = req.headers['x-twilio-signature'];
      // Validate against the exact external URL (incl. any query string via req.url) + all params.
      const url = `${base}${req.url}`;
      if (!deps.provider.verifySignature(url, typeof signature === 'string' ? signature : undefined, params)) {
        // Fail closed on missing/invalid signature or missing token. 403 is Twilio's own convention.
        return reply.code(403).send();
      }

      // Inbound-provider selection: when Twilio is NOT the selected inbound provider, acknowledge with
      // valid TwiML (200) AFTER signature validation but persist/enqueue nothing. Validating first keeps
      // the security posture intact; only ingestion is skipped, so Meta remains the sole processor and
      // no duplicate events/jobs are created.
      if (deps.active === false) return reply.code(200).type('text/xml').send(EMPTY_TWIML);

      const event = deps.provider.parseInbound(params);
      if (!event || event.kind !== 'message') {
        // Signature-verified but nothing processable (e.g. no MessageSid / unsupported callback):
        // keep the raw post for audit and ACK so Twilio does not retry a permanent non-error.
        try {
          await deps.inboundEventsRepo.insertIfNew({
            eventKey: `rawpost:twilio:${createHash('sha256').update(JSON.stringify(params)).digest('hex')}`,
            provider: 'whatsapp',
            providerMessageId: null,
            kind: 'unparsed',
            payload: {},
            rawPost: params,
            state: 'failed',
            lastError: 'twilio: no processable message',
          });
        } catch (err) {
          req.log.error({ err }, 'twilio raw post persistence failed');
          return reply.code(500).type('text/xml').send(EMPTY_TWIML);
        }
        req.log.warn('twilio webhook had no processable message; persisted raw post');
        return reply.code(200).type('text/xml').send(EMPTY_TWIML);
      }

      const item = event.message;
      // Reuse the Meta idempotency namespace so dedup + downstream keys (relay:/gbid:) are identical.
      const eventKey = `msg:${item.providerMessageId}`;
      try {
        await deps.db.transaction(async (tx) => {
          const exec = tx as unknown as Db;
          const { inserted, id } = await deps.inboundEventsRepo.insertIfNew(
            {
              eventKey,
              provider: 'whatsapp',
              providerMessageId: item.providerMessageId,
              kind: 'message',
              payload: item,
              rawPost: params,
            },
            exec,
          );
          // Duplicate Twilio retry (same MessageSid): row already exists, enqueue nothing.
          if (!inserted) return;
          await deps.outboxRepo.enqueue(
            {
              type: 'process_inbound_whatsapp',
              payload: { inboundEventId: id, message: item },
              idempotencyKey: eventKey,
            },
            exec,
          );
        });
      } catch (err) {
        // Transient failure: 500 so Twilio redelivers; dedup + idempotency keys make retries safe.
        req.log.error({ err }, 'twilio inbound event handling failed');
        return reply.code(500).type('text/xml').send(EMPTY_TWIML);
      }
      return reply.code(200).type('text/xml').send(EMPTY_TWIML);
    }));
  };
}
