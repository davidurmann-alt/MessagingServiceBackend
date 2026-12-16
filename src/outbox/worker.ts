import type { Logger } from 'pino';
import type { OutboxJob, OutboxRepo } from './repo.js';
import type { HandlerRegistry } from './registry.js';
import { nextAttemptAt } from './backoff.js';
import { newCorrelationId, withCorrelationId } from '../logging/request-context.js';
import { sanitizeAlertText } from '../logging/sanitize.js';

function timeout<T>(p: Promise<T>, ms: number, what: string): Promise<T | void> {
  let t: NodeJS.Timeout | undefined;
  return Promise.race([
    p,
    new Promise<void>((_, rej) => {
      t = setTimeout(() => rej(new Error(`${what} timed out after ${ms}ms`)), ms);
    }),
  ]).finally(() => t && clearTimeout(t));
}

export interface OutboxWorkerOptions {
  repo: OutboxRepo;
  registry: HandlerRegistry;
  alerter: { alert(text: string): Promise<void> };
  logger: Logger;
  maxAttempts: number;
  backoffBaseMs: number;
  pollIntervalMs: number;
  batchSize?: number;
  /** Max wait for in-flight work in stop() (default 10s). */
  stopTimeoutMs?: number;
  /** Max wait for a dead-letter alert to send (default 5s). */
  alertTimeoutMs?: number;
}

export class OutboxWorker {
  private timer: NodeJS.Timeout | undefined;
  private inFlight: Promise<number> | undefined;
  private stopped = true;

  constructor(private readonly o: OutboxWorkerOptions) {}

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    this.timer = setInterval(() => {
      if (this.stopped || this.inFlight) return; // no overlapping passes
      this.inFlight = this.runOnce()
        .catch((err) => {
          this.o.logger.error({ err }, 'outbox pass failed');
          return 0;
        })
        .finally(() => {
          this.inFlight = undefined;
        });
    }, this.o.pollIntervalMs);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    if (!this.inFlight) return;
    try {
      await timeout(this.inFlight, this.o.stopTimeoutMs ?? 10_000, 'outbox drain');
    } catch (err) {
      this.o.logger.error({ err }, 'outbox drain did not finish; shutting down anyway');
    }
  }

  async runOnce(now: Date = new Date()): Promise<number> {
    const jobs = await this.o.repo.claimDue(this.o.batchSize ?? 20, now);
    for (const job of jobs) {
      try {
        await this.process(job, now);
      } catch (err) {
        this.o.logger.error({ err, jobId: job.id }, 'outbox job bookkeeping failed');
      }
    }
    return jobs.length;
  }

  private process(job: OutboxJob, now: Date): Promise<void> {
    const p = job.payload as { correlationId?: unknown } | null;
    const correlationId = newCorrelationId(p?.correlationId);
    return withCorrelationId(correlationId, () =>
      this.processJob(job, now, this.o.logger.child({ correlationId, jobId: job.id, type: job.type })),
    );
  }

  private async deadLetter(job: OutboxJob, msg: string, attempts: number, logger: Logger): Promise<void> {
    await this.o.repo.markDead(job.id, msg);
    logger.error({ attempts }, 'outbox job dead-lettered');
    try {
      await timeout(
        this.o.alerter.alert(
          sanitizeAlertText(`Outbox job dead-lettered: ${job.type} (${job.id}) after ${attempts} attempts: ${msg}`),
        ),
        this.o.alertTimeoutMs ?? 5000,
        'dead-letter alert',
      );
    } catch (aerr) {
      logger.error({ err: aerr }, 'dead-letter alert failed');
    }
  }

  private async processJob(job: OutboxJob, now: Date, logger: Logger): Promise<void> {
    const { repo, registry } = this.o;
    logger.info('outbox job processing');
    const handler = registry.get(job.type);
    if (!handler) {
      logger.error('no handler for outbox job type; dead-lettering');
      await this.deadLetter(job, `no handler for type ${job.type}`, job.attempts + 1, logger);
      return;
    }
    try {
      await handler(job);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const attempts = job.attempts + 1;
      const nonRetryable = (err as { retryable?: unknown } | null)?.retryable === false;
      if (nonRetryable || attempts >= this.o.maxAttempts) {
        await this.deadLetter(job, msg, attempts, logger);
      } else {
        await repo.markRetry(job.id, nextAttemptAt(attempts, this.o.backoffBaseMs, now), msg);
        logger.warn({ attempts }, 'outbox job failed; retry scheduled');
      }
      return;
    }
    await repo.markSucceeded(job.id);
  }
}
