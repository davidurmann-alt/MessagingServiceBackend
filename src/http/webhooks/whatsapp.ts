import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { inRequestContext } from '../../logging/request-context.js';
import type { Db } from '../../db/client.js';
import type { InboundEventsRepo } from '../../db/inbound-events.repo.js';
import type { OutboxRepo } from '../../outbox/repo.js';
import type { WhatsAppCloudProvider } from '../../providers/whatsapp/provider.js';

export interface WhatsAppWebhookDeps {
  db: Db;
  provider: WhatsAppCloudProvider;
  inboundEventsRepo: InboundEventsRepo;
  outboxRepo: OutboxRepo;
  /**
   * Whether Meta is the selected inbound provider. When false, the route still registers and still
   * validates the HMAC (bad signatures are still rejected), but a valid request is quiet-acked (200)
   * WITHOUT creating any inbound event, message, or outbox job — so the same physical message is not
   * ingested by both providers. Defaults to true (unchanged behavior when unset).
   */
  active?: boolean;
}

export function whatsappWebhookRoutes(deps: WhatsAppWebhookDeps) {
  return async function (app: FastifyInstance): Promise<void> {
    // Encapsulated parser: keep exact raw bytes for HMAC verification, plus parsed JSON.
    app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
      const buf = body as Buffer;
      (req as unknown as { rawBody: Buffer }).rawBody = buf;
      try {
        done(null, buf.length ? JSON.parse(buf.toString('utf8')) : {});
      } catch (err) {
        (err as { statusCode?: number }).statusCode = 400;
        done(err as Error);
      }
    });

    app.get('/webhooks/whatsapp', async (req, reply) => {
      const challenge = deps.provider.verifyChallenge(req.query as Record<string, unknown>);
      if (challenge === null) return reply.code(403).send();
      return reply.code(200).type('text/plain').send(challenge);
    });

    app.post('/webhooks/whatsapp', (req, reply) => inRequestContext(req, async () => {
      const rawBody = (req as unknown as { rawBody?: Buffer }).rawBody ?? Buffer.alloc(0);
      const sig = req.headers['x-hub-signature-256'];
      if (typeof sig !== 'string' || !deps.provider.verifySignature(rawBody, sig)) {
        return reply.code(401).send();
      }
      // Inbound-provider selection: when Meta is NOT the selected inbound provider, acknowledge (200)
      // AFTER signature validation but persist/enqueue nothing. Validating first keeps the security
      // posture intact (a forged request is still 401); only ingestion is skipped, so Twilio remains
      // the sole processor and no duplicate events/jobs are created.
      if (deps.active === false) return reply.code(200).send();
      const body = req.body;
      let events: ReturnType<WhatsAppCloudProvider['parseInbound']> = [];
      let parseError: string | null = null;
      try {
        events = deps.provider.parseInbound(body);
      } catch (err) {
        req.log.error({ err }, 'whatsapp parse failed');
        parseError = err instanceof Error ? err.message : String(err);
      }
      let failed = false;
      if (events.length === 0) {
        // Signature-verified but nothing parseable: keep the raw POST as an audit/durability record
        // (never silently lost). Not enqueued: there is nothing to process.
        req.log.warn({ parseError }, 'whatsapp webhook yielded no events; persisting raw post');
        try {
          await deps.inboundEventsRepo.insertIfNew({
            eventKey: `rawpost:${createHash('sha256').update(rawBody).digest('hex')}`,
            provider: 'whatsapp',
            providerMessageId: null,
            kind: 'unparsed',
            payload: {},
            rawPost: body,
            state: 'failed',
            lastError: parseError ?? 'no events parsed',
          });
        } catch (err) {
          failed = true;
          req.log.error({ err }, 'whatsapp raw post persistence failed');
        }
      }
      for (const ev of events) {
        try {
          const isMsg = ev.kind === 'message';
          const item = ev.kind === 'message' ? ev.message : ev.status;
          const eventKey =
            ev.kind === 'message'
              ? `msg:${ev.message.providerMessageId}`
              : `status:${ev.status.providerMessageId}:${ev.status.status}`;
          // Inbound row and its outbox job commit atomically (transactional outbox).
          await deps.db.transaction(async (tx) => {
            const exec = tx as unknown as Db;
            const { inserted, id } = await deps.inboundEventsRepo.insertIfNew(
              {
                eventKey,
                provider: 'whatsapp',
                providerMessageId: item.providerMessageId,
                kind: ev.kind,
                payload: item,
                rawPost: body,
              },
              exec,
            );
            if (!inserted) return;
            await deps.outboxRepo.enqueue(
              {
                type: isMsg ? 'process_inbound_whatsapp' : 'handle_whatsapp_status',
                payload: isMsg
                  ? { inboundEventId: id, message: item }
                  : { inboundEventId: id, status: item },
                idempotencyKey: eventKey,
              },
              exec,
            );
          });
        } catch (err) {
          failed = true;
          req.log.error({ err }, 'whatsapp inbound event handling failed');
        }
      }
      // Any failure -> 500 so Meta redelivers; dedup + idempotency keys make retries safe.
      if (failed) return reply.code(500).send();
      return reply.code(200).send();
    }));
  };
}
