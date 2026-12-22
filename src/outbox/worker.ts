import type { Logger } from 'pino';
import type { LaneFilter, OutboxJob, OutboxRepo } from './repo.js';
import type { HandlerRegistry } from './registry.js';
import { nextAttemptAt } from './backoff.js';
import { DeferJobError, incidentOf, isPermanent, retryAfterOf } from './errors.js';
import { newCorrelationId, withCorrelationId } from '../logging/request-context.js';
import { sanitizeAlertText } from '../logging/sanitize.js';
import { AlertThrottle } from '../alerting/throttle.js';

function timeout<T>(p: Promise<T>, ms: number, what: string): Promise<T | void> {
  let t: NodeJS.Timeout | undefined;
  return Promise.race([
    p,
    new Promise<void>((_, rej) => {
      t = setTimeout(() => rej(new Error(`${what} timed out after ${ms}ms`)), ms);
    }),
  ]).finally(() => t && clearTimeout(t));
}

/** A handler that exceeded the per-job budget. Retried (it may be a transient hang), never awaited forever. */
class JobTimeoutError extends Error {
  readonly name = 'JobTimeoutError';
  constructor(ms: number, readonly retryAfterMs: number) {
    super(`handler timed out after ${ms}ms`);
  }
}

export interface OutboxWorkerOptions {
  repo: OutboxRepo;
  registry: HandlerRegistry;
  alerter: { alert(text: string): Promise<void> };
  logger: Logger;
  maxAttempts: number;
  backoffBaseMs: number;
  pollIntervalMs: number;
  /** Jobs claimed per pass. In production set it equal to `concurrency` so no claimed job ever waits. */
  batchSize?: number;
  /** Jobs run at the same time within a pass (default 1 = sequential, today's behaviour). */
  concurrency?: number;
  /** Which job types this worker claims (delivery vs Guided Boost lanes). Default: all types. */
  lane?: LaneFilter & { name?: string };
  /**
   * Per-job budget. Must be below the visibility timeout, or a slow job is reclaimed by another worker
   * while still running. Default 60s.
   */
  jobTimeoutMs?: number;
  /** Delay before re-trying a job paused by an operational incident (revoked key etc). Default 5 min. */
  incidentRetryMs?: number;
  /** Shared across lanes so one incident raises one alert, not one per lane. */
  alertThrottle?: AlertThrottle;
  /** Max wait for in-flight work in stop() (default 10s). */
  stopTimeoutMs?: number;
  /** Max wait for a dead-letter alert to send (default 5s). */
  alertTimeoutMs?: number;
}

export interface WorkerHealth {
  lane: string;
  running: boolean;
  healthy: boolean;
  lastProgressAt: string | null;
  staleAfterMs: number;
}

export class OutboxWorker {
  private timer: NodeJS.Timeout | undefined;
  private inFlight: Promise<number> | undefined;
  /** Not polling (never started, or stopped). */
  private stopped = true;
  /** stop() was called: finish what's running, start nothing new. Distinct from "never started". */
  private stopping = false;
  private lastProgress = 0;
  private readonly throttle: AlertThrottle;

  constructor(private readonly o: OutboxWorkerOptions) {
    this.throttle = o.alertThrottle ?? new AlertThrottle(10 * 60_000);
  }

  private get laneName(): string {
    return this.o.lane?.name ?? 'all';
  }

  private get jobTimeoutMs(): number {
    return this.o.jobTimeoutMs ?? 60_000;
  }

  /** A pass that stops making progress for this long means the worker is stuck (each job is bounded). */
  private get staleAfterMs(): number {
    return this.jobTimeoutMs + Math.max(3 * this.o.pollIntervalMs, 15_000) + 5_000;
  }

  start(): void {
    if (this.timer || !this.stopped) return;
    this.stopped = false;
    this.stopping = false;
    this.lastProgress = Date.now();
    this.schedule(0);
  }

  /**
   * Chain passes with setTimeout: when a pass found work, run the next one immediately (throughput
   * without claiming more than can start); when idle, wait the poll interval. Never overlaps passes.
   */
  private schedule(delayMs: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.stopped) return;
      this.inFlight = this.runOnce()
        .catch((err) => {
          this.o.logger.error({ err, lane: this.laneName }, 'outbox pass failed');
          return 0;
        })
        .finally(() => {
          this.inFlight = undefined;
        });
      void this.inFlight.then((n) => this.schedule(n > 0 ? 0 : this.o.pollIntervalMs));
    }, delayMs);
  }

  /**
   * Stop claiming, let in-flight jobs finish, hand back claimed jobs that never started.
   * Resolves `true` when everything drained, `false` when the grace period ran out with a handler
   * still running (the caller must then NOT close the DB under it).
   */
  async stop(): Promise<boolean> {
    this.stopped = true;
    this.stopping = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.inFlight) return true;
    try {
      await timeout(this.inFlight, this.o.stopTimeoutMs ?? 10_000, 'outbox drain');
      return true;
    } catch (err) {
      this.o.logger.error({ err, lane: this.laneName }, 'outbox drain did not finish; shutting down anyway');
      return false;
    }
  }

  health(now: number = Date.now()): WorkerHealth {
    const running = !this.stopped;
    return {
      lane: this.laneName,
      running,
      healthy: running && now - this.lastProgress < this.staleAfterMs,
      lastProgressAt: this.lastProgress ? new Date(this.lastProgress).toISOString() : null,
      staleAfterMs: this.staleAfterMs,
    };
  }

  async runOnce(now: Date = new Date()): Promise<number> {
    const jobs = await this.o.repo.claimDue(this.o.batchSize ?? 20, now, this.o.lane);
    // Heartbeat only after a SUCCESSFUL claim: a lane whose claim fails on every pass (lock timeouts,
    // permissions, schema drift) must go stale and fail readiness, not look healthy while doing nothing.
    this.lastProgress = Date.now();
    const queue = [...jobs];
    const notStarted: string[] = [];
    const runner = async (): Promise<void> => {
      for (let job = queue.shift(); job; job = queue.shift()) {
        if (this.stopping) {
          // Shutting down: don't start new work. Hand it back now instead of after the visibility timeout.
          notStarted.push(job.id, ...queue.splice(0).map((j) => j.id));
          return;
        }
        try {
          await this.process(job, now);
        } catch (err) {
          this.o.logger.error({ err, jobId: job.id, lane: this.laneName }, 'outbox job bookkeeping failed');
        }
        this.lastProgress = Date.now();
      }
    };
    const n = Math.max(1, Math.min(this.o.concurrency ?? 1, queue.length || 1));
    await Promise.all(Array.from({ length: n }, () => runner()));
    if (notStarted.length > 0) {
      try {
        const released = await this.o.repo.releaseClaims(notStarted);
        this.o.logger.info({ released, lane: this.laneName }, 'released claimed jobs that had not started');
      } catch (err) {
        // Not fatal: they become reclaimable after the visibility timeout.
        this.o.logger.error({ err, lane: this.laneName }, 'failed to release unstarted jobs');
      }
    }
    this.lastProgress = Date.now();
    return jobs.length;
  }

  private process(job: OutboxJob, now: Date): Promise<void> {
    const p = job.payload as { correlationId?: unknown } | null;
    const correlationId = newCorrelationId(p?.correlationId);
    return withCorrelationId(correlationId, () =>
      this.processJob(job, now, this.o.logger.child({ correlationId, jobId: job.id, type: job.type, lane: this.laneName })),
    );
  }

  private async alert(key: string, text: string, logger: Logger): Promise<void> {
    const admitted = this.throttle.admit(key, sanitizeAlertText(text));
    if (admitted === null) return;
    try {
      await timeout(this.o.alerter.alert(admitted), this.o.alertTimeoutMs ?? 5000, 'alert');
    } catch (aerr) {
      logger.error({ err: aerr }, 'alert failed');
    }
  }

  private async deadLetter(job: OutboxJob, msg: string, attempts: number, logger: Logger): Promise<void> {
    await this.o.repo.markDead(job.id, msg);
    logger.error({ attempts }, 'outbox job dead-lettered');
    await this.alert(`dead:${job.type}`, `Outbox job dead-lettered: ${job.type} (${job.id}) after ${attempts} attempts: ${msg}`, logger);
  }

  /** Backoff from the CURRENT time: a long pass must not schedule a retry that is already in the past. */
  private freshNow(passNow: Date): Date {
    return new Date(Math.max(passNow.getTime(), Date.now()));
  }

  private async runWithTimeout(handler: (j: OutboxJob) => Promise<void>, job: OutboxJob): Promise<void> {
    const ms = this.jobTimeoutMs;
    let t: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        handler(job),
        new Promise<never>((_, rej) => {
          // On timeout the handler can't be cancelled; delay the retry by a further budget so the
          // abandoned run can finish first. Handlers are idempotent, so an overlap is safe, not wrong.
          t = setTimeout(() => rej(new JobTimeoutError(ms, ms)), ms);
        }),
      ]);
    } finally {
      if (t) clearTimeout(t);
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
    // Poison guard: a job reclaimed after crashing/hanging the worker has its attempts counted at
    // reclaim. Once it has used its budget it is dead-lettered instead of being run again.
    if (job.attempts >= this.o.maxAttempts) {
      await this.deadLetter(job, `exceeded ${this.o.maxAttempts} attempts; last: ${job.lastError ?? 'unknown'}`, job.attempts, logger);
      return;
    }
    try {
      await this.runWithTimeout(handler, job);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const base = this.freshNow(now);
      if (err instanceof DeferJobError) {
        await repo.markDeferred(job.id, new Date(base.getTime() + err.delayMs), msg);
        logger.info({ delayMs: err.delayMs }, 'outbox job deferred');
        return;
      }
      const incident = incidentOf(err);
      if (incident) {
        // Operational incident: pause without consuming the retry budget, alert once per window.
        const delay = this.o.incidentRetryMs ?? 300_000;
        await repo.markDeferred(job.id, new Date(base.getTime() + delay), msg);
        logger.error({ incident, delayMs: delay }, 'outbox job paused by operational incident');
        await this.alert(`incident:${incident}`, `Operational incident (${incident}): jobs are paused and will retry every ${Math.round(delay / 1000)}s. ${msg}`, logger);
        return;
      }
      const attempts = job.attempts + 1;
      if (isPermanent(err) || attempts >= this.o.maxAttempts) {
        await this.deadLetter(job, msg, attempts, logger);
        return;
      }
      let next = nextAttemptAt(attempts, this.o.backoffBaseMs, base);
      const after = retryAfterOf(err);
      if (after !== undefined && next.getTime() < base.getTime() + after) next = new Date(base.getTime() + after);
      await repo.markRetry(job.id, next, msg);
      logger.warn({ attempts }, 'outbox job failed; retry scheduled');
      return;
    }
    await repo.markSucceeded(job.id);
  }
}
