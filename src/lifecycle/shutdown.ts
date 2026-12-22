import type { Logger } from 'pino';

export interface ShutdownDeps {
  app: { close(): Promise<unknown> };
  /** Resolve `false` when the drain timed out with a handler still running. */
  worker: { stop(): Promise<void | boolean> };
  db: { close(): Promise<unknown> };
  logger: Logger;
}

/**
 * One deterministic sequence: stop accepting requests, drain the outbox worker, close the DB.
 * Idempotent: repeated calls (e.g. SIGINT then SIGTERM) share the same run.
 *
 * If the drain ran out of time with a handler still running, the DB is deliberately NOT closed: closing
 * it under a handler that has just sent a WhatsApp message makes its "sent" commit fail, and the job
 * would re-send after restart. The process exits anyway; the connection dies with it.
 */
export function createShutdown(d: ShutdownDeps): () => Promise<void> {
  let running: Promise<void> | undefined;
  const step = async <T>(name: string, fn: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await fn();
    } catch (err) {
      d.logger.error({ err, step: name }, 'shutdown step failed');
      return undefined;
    }
  };
  return () =>
    (running ??= (async () => {
      d.logger.info('shutting down');
      await step('http', () => d.app.close());
      const drained = await step('worker', () => d.worker.stop());
      if (drained === false) {
        d.logger.warn('outbox work still running after the grace period; leaving the DB open for it until exit');
      } else {
        await step('db', () => d.db.close());
      }
      d.logger.info('shutdown complete');
    })());
}
