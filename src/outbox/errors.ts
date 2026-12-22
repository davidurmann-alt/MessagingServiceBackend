/**
 * How a handler failure should be treated by the outbox worker, beyond plain throw/retry.
 *
 * Plain Error                 -> retry with exponential backoff; dead-letter after maxAttempts.
 * error.retryable === false   -> dead-letter now (a permanent, payload-level failure).
 * error.retryAfterMs          -> retry, but not before this delay (e.g. Telegram 429 retry_after).
 * error.incident              -> an operational incident (revoked key, upstream not configured): the
 *                                job is paused WITHOUT consuming an attempt and one throttled alert is
 *                                raised. Dead-lettering every job during a key rotation would lose them.
 * DeferJobError               -> not a failure: reschedule after `delayMs` without consuming an attempt
 *                                (used to wait for an earlier message of the same conversation).
 */
export class DeferJobError extends Error {
  readonly name = 'DeferJobError';
  constructor(readonly delayMs: number, reason: string) {
    super(reason);
  }
}

export function incidentOf(err: unknown): string | undefined {
  const v = (err as { incident?: unknown } | null)?.incident;
  return typeof v === 'string' && v !== '' ? v : undefined;
}

export function retryAfterOf(err: unknown): number | undefined {
  const v = (err as { retryAfterMs?: unknown } | null)?.retryAfterMs;
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined;
}

export function isPermanent(err: unknown): boolean {
  return (err as { retryable?: unknown } | null)?.retryable === false;
}
