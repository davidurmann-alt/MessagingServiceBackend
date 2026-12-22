import { getCorrelationId } from './request-context.js';
import { pino, type Logger } from 'pino';

/** Drop the query string: it can carry secrets (Meta's GET verification sends `hub.verify_token`). */
export function stripQuery(url: unknown): unknown {
  return typeof url === 'string' ? url.split('?')[0] : url;
}

type ReqLike = {
  method?: string;
  url?: string;
  host?: string;
  ip?: string;
  headers?: Record<string, unknown>;
  socket?: { remoteAddress?: string; remotePort?: number };
};

/**
 * Request serializer used for Fastify's "incoming request" lines. Same fields as Fastify's default,
 * except the URL is logged WITHOUT its query string. Headers and bodies are never logged.
 */
export function serializeReq(req: ReqLike): Record<string, unknown> {
  return {
    method: req.method,
    url: stripQuery(req.url),
    host: req.host ?? req.headers?.host,
    remoteAddress: req.ip ?? req.socket?.remoteAddress,
    remotePort: req.socket?.remotePort,
  };
}

export function createLogger(level: string, destination?: NodeJS.WritableStream): Logger {
  return pino({
    level,
    serializers: { req: serializeReq },
    // Handler-level logs inherit the ambient correlation id (set per request / per outbox job).
    mixin: () => {
      const id = getCorrelationId();
      return id ? { correlationId: id } : {};
    },
  }, destination);
}
