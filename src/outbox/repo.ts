import { eq, sql, type SQL } from 'drizzle-orm';
import { getCorrelationId } from '../logging/request-context.js';
import type { Db } from '../db/client.js';
import { outbox, type OutboxType } from '../db/schema.js';

export type { OutboxType };
export type OutboxJob = typeof outbox.$inferSelect;

export interface EnqueueInput {
  type: OutboxType;
  payload: unknown;
  idempotencyKey?: string;
  nextAttemptAt?: Date;
}

/** Atomic claim: lock due rows (other claimers skip them) and flip them to in_progress. */
export const DEFAULT_VISIBILITY_TIMEOUT_MS = 120_000;

/** A worker lane: which job types it may claim. `include` wins; else everything not in `exclude`. */
export interface LaneFilter {
  include?: readonly OutboxType[];
  exclude?: readonly OutboxType[];
}

export const RECLAIM_NOTE = 'reclaimed after visibility timeout (previous run did not finish: crash, kill or hang)';

function typeFilter(lane?: LaneFilter): SQL {
  if (lane?.include && lane.include.length > 0) {
    return sql`and type in (${sql.join(lane.include.map((t) => sql`${t}`), sql`, `)})`;
  }
  if (lane?.exclude && lane.exclude.length > 0) {
    return sql`and type not in (${sql.join(lane.exclude.map((t) => sql`${t}`), sql`, `)})`;
  }
  return sql``;
}

/**
 * Atomic claim: lock due rows (other claimers skip them) and flip them to in_progress.
 * Also reclaims in_progress jobs whose claim is older than the visibility timeout (crashed/killed worker).
 *
 * A reclaim COUNTS AS AN ATTEMPT: a job that kills or hangs the process every time it runs would
 * otherwise be reclaimed forever without ever reaching maxAttempts (the worker dead-letters a claimed
 * job whose attempts already reached the maximum before running it again).
 */
export function claimQuery(
  now: Date,
  limit: number,
  visibilityTimeoutMs: number = DEFAULT_VISIBILITY_TIMEOUT_MS,
  lane?: LaneFilter,
): SQL {
  const staleBefore = new Date(now.getTime() - visibilityTimeoutMs);
  return sql`update outbox set
      attempts = case when outbox.state = 'in_progress' then outbox.attempts + 1 else outbox.attempts end,
      last_error = case
        when outbox.state <> 'in_progress' then outbox.last_error
        -- already annotated by an earlier reclaim: keep it (the original error stays at the tail)
        when outbox.last_error like ${RECLAIM_NOTE + '%'} then outbox.last_error
        else left(${RECLAIM_NOTE} || coalesce('; previous: ' || outbox.last_error, ''), 1000) end,
      state = 'in_progress', claimed_at = ${now.toISOString()}::timestamptz, updated_at = now()
    where id in (
      select id from outbox
      where ((state = 'pending' and next_attempt_at <= ${now.toISOString()}::timestamptz)
         or (state = 'in_progress' and claimed_at < ${staleBefore.toISOString()}::timestamptz))
      ${typeFilter(lane)}
      order by next_attempt_at
      for update skip locked
      limit ${limit}
    )
    returning *`;
}

type RawOutboxRow = {
  id: string;
  type: OutboxType;
  payload: unknown;
  idempotency_key: string | null;
  state: OutboxJob['state'];
  attempts: number;
  next_attempt_at: string | Date;
  last_error: string | null;
  claimed_at: string | Date | null;
  created_at: string | Date;
  updated_at: string | Date;
};

const d = (v: string | Date) => (v instanceof Date ? v : new Date(v));

export class OutboxRepo {
  constructor(
    private readonly db: Db,
    private readonly visibilityTimeoutMs: number = DEFAULT_VISIBILITY_TIMEOUT_MS,
  ) {}

  async enqueue(job: EnqueueInput, exec: Db = this.db): Promise<{ id: string; inserted: boolean }> {
    // Thread the ambient correlation id through the payload so the worker can log it.
    const cid = getCorrelationId();
    const raw = job.payload ?? {};
    const payload =
      cid && typeof raw === 'object' && !Array.isArray(raw) && !('correlationId' in raw)
        ? { ...(raw as object), correlationId: cid }
        : raw;
    const values = {
      type: job.type,
      payload,
      idempotencyKey: job.idempotencyKey ?? null,
      ...(job.nextAttemptAt ? { nextAttemptAt: job.nextAttemptAt } : {}),
    };
    if (job.idempotencyKey) {
      const rows = await exec
        .insert(outbox)
        .values(values)
        .onConflictDoNothing({ target: outbox.idempotencyKey })
        .returning({ id: outbox.id });
      if (rows[0]) return { id: rows[0].id, inserted: true };
      const [existing] = await exec
        .select({ id: outbox.id })
        .from(outbox)
        .where(eq(outbox.idempotencyKey, job.idempotencyKey));
      return { id: existing!.id, inserted: false };
    }
    const [row] = await exec.insert(outbox).values(values).returning({ id: outbox.id });
    return { id: row!.id, inserted: true };
  }

  get visibilityTimeout(): number {
    return this.visibilityTimeoutMs;
  }

  async claimDue(limit: number, now: Date = new Date(), lane?: LaneFilter): Promise<OutboxJob[]> {
    const res = (await this.db.execute(claimQuery(now, limit, this.visibilityTimeoutMs, lane))) as unknown as { rows: RawOutboxRow[] };
    return res.rows.map((r) => ({
      id: r.id,
      type: r.type,
      payload: r.payload,
      idempotencyKey: r.idempotency_key,
      state: r.state,
      attempts: r.attempts,
      nextAttemptAt: d(r.next_attempt_at),
      lastError: r.last_error,
      claimedAt: r.claimed_at ? d(r.claimed_at) : null,
      createdAt: d(r.created_at),
      updatedAt: d(r.updated_at),
    }));
  }

  async getById(id: string): Promise<OutboxJob | undefined> {
    const [row] = await this.db.select().from(outbox).where(eq(outbox.id, id));
    return row;
  }

  async markSucceeded(id: string): Promise<void> {
    await this.db
      .update(outbox)
      .set({ state: 'succeeded', updatedAt: new Date() })
      .where(eq(outbox.id, id));
  }

  async markRetry(id: string, nextAttemptAt: Date, lastError: string): Promise<void> {
    await this.db
      .update(outbox)
      .set({
        state: 'pending',
        attempts: sql`${outbox.attempts} + 1`,
        nextAttemptAt,
        lastError,
        updatedAt: new Date(),
      })
      .where(eq(outbox.id, id));
  }

  async markDead(id: string, lastError: string): Promise<void> {
    await this.db
      .update(outbox)
      .set({ state: 'dead', attempts: sql`${outbox.attempts} + 1`, lastError, updatedAt: new Date() })
      .where(eq(outbox.id, id));
  }

  /** Reschedule WITHOUT consuming an attempt (incident pause, ordering wait). */
  async markDeferred(id: string, nextAttemptAt: Date, lastError: string): Promise<void> {
    await this.db
      .update(outbox)
      .set({ state: 'pending', nextAttemptAt, lastError, updatedAt: new Date() })
      .where(eq(outbox.id, id));
  }

  /**
   * Hand claimed-but-not-started jobs straight back (graceful shutdown), so they don't sit in_progress
   * until the visibility timeout. No attempt is consumed: they never ran. Only touches rows still
   * in_progress, so a job another worker already finished is left alone.
   */
  async releaseClaims(ids: string[]): Promise<number> {
    if (ids.length === 0) return 0;
    const res = (await this.db.execute(sql`update outbox set state = 'pending', claimed_at = null, updated_at = now()
      where state = 'in_progress' and id in (${sql.join(ids.map((i) => sql`${i}`), sql`, `)}) returning id`)) as unknown as { rows: unknown[] };
    return res.rows.length;
  }

  /**
   * Is an EARLIER outbound step for this conversation still unfinished? Used to keep replies to one
   * guest in the order the agent wrote them. "Earlier" = an unfinished claim or send whose sequence
   * point (its originating claim's time, else its own creation time) precedes `seqAt`.
   */
  async hasEarlierUnfinishedOutbound(conversationId: string, seqAt: Date, excludeId: string): Promise<boolean> {
    const res = (await this.db.execute(sql`select 1 from outbox
      where state in ('pending', 'in_progress') and id <> ${excludeId}
        and type in ('gb_claim', 'wa_send_outbound')
        and payload->>'conversationId' = ${conversationId}
        and coalesce((payload->>'seqAt')::timestamptz, created_at) < ${seqAt.toISOString()}::timestamptz
      limit 1`)) as unknown as { rows: unknown[] };
    return res.rows.length > 0;
  }

  /**
   * Is this inbound message's gb_identify still unfinished (pending or running)? false means it
   * succeeded, was dead-lettered, or was never enqueued — in the last two cases waiting is pointless.
   */
  async isIdentifyPending(messageId: string): Promise<boolean> {
    const res = (await this.db.execute(sql`select 1 from outbox
      where type = 'gb_identify' and state in ('pending', 'in_progress') and payload->>'messageId' = ${messageId}
      limit 1`)) as unknown as { rows: unknown[] };
    return res.rows.length > 0;
  }

  /**
   * Operator requeue of dead jobs (e.g. after a key rotation was fixed). Resets attempts so the job
   * gets a full retry budget again; keeps a note of why it was dead. Filters narrow the blast radius.
   */
  async requeueDead(
    f: { type?: OutboxType; since?: Date; ids?: string[]; limit: number; excludeTypes?: readonly OutboxType[] },
    apply: boolean,
  ): Promise<{ matched: number; requeued: number }> {
    const where = sql`state = 'dead'
      ${f.type ? sql`and type = ${f.type}` : sql``}
      ${f.excludeTypes && f.excludeTypes.length ? sql`and type not in (${sql.join(f.excludeTypes.map((t) => sql`${t}`), sql`, `)})` : sql``}
      ${f.since ? sql`and updated_at >= ${f.since.toISOString()}::timestamptz` : sql``}
      ${f.ids && f.ids.length ? sql`and id in (${sql.join(f.ids.map((i) => sql`${i}`), sql`, `)})` : sql``}`;
    const matched = (await this.db.execute(sql`select id from outbox where ${where} order by updated_at limit ${f.limit}`)) as unknown as { rows: { id: string }[] };
    if (!apply || matched.rows.length === 0) return { matched: matched.rows.length, requeued: 0 };
    const ids = matched.rows.map((r) => r.id);
    const res = (await this.db.execute(sql`update outbox set state = 'pending', attempts = 0, next_attempt_at = now(), claimed_at = null,
        last_error = left('requeued by operator; was: ' || coalesce(last_error, ''), 1000), updated_at = now()
      where state = 'dead' and id in (${sql.join(ids.map((i) => sql`${i}`), sql`, `)}) returning id`)) as unknown as { rows: unknown[] };
    return { matched: ids.length, requeued: res.rows.length };
  }

  /**
   * Retention: delete SUCCEEDED jobs older than `olderThan`. Safe because duplicate protection for
   * replays lives elsewhere (inbound_events.event_key, messages.outbound_key, per-chat relay rows);
   * only a duplicate enqueue days later of an already-succeeded key could slip through.
   */
  async pruneSucceeded(olderThan: Date, apply: boolean, limit: number): Promise<{ matched: number; deleted: number }> {
    const c = (await this.db.execute(sql`select count(*)::int as n from (select 1 from outbox where state = 'succeeded'
      and updated_at < ${olderThan.toISOString()}::timestamptz limit ${limit}) s`)) as unknown as { rows: { n: number }[] };
    const matched = Number(c.rows[0]?.n ?? 0);
    if (!apply || matched === 0) return { matched, deleted: 0 };
    const res = (await this.db.execute(sql`delete from outbox where id in (select id from outbox where state = 'succeeded'
      and updated_at < ${olderThan.toISOString()}::timestamptz limit ${limit}) returning id`)) as unknown as { rows: unknown[] };
    return { matched, deleted: res.rows.length };
  }

  /** Read-only operational summary. Never returns payloads (they hold guest phones and text). */
  async summary(now: Date): Promise<OutboxSummary> {
    const staleBefore = new Date(now.getTime() - this.visibilityTimeoutMs).toISOString();
    const byState = (await this.db.execute(sql`select type, state, count(*)::int as n from outbox
      where state <> 'succeeded' group by type, state order by type, state`)) as unknown as { rows: { type: string; state: string; n: number }[] };
    const oldest = (await this.db.execute(sql`select min(created_at) as oldest_pending, min(next_attempt_at) as next_due,
        count(*) filter (where next_attempt_at <= ${now.toISOString()}::timestamptz)::int as due
      from outbox where state = 'pending'`)) as unknown as { rows: { oldest_pending: string | Date | null; next_due: string | Date | null; due: number }[] };
    const stale = (await this.db.execute(sql`select id, type, attempts, claimed_at from outbox
      where state = 'in_progress' and claimed_at < ${staleBefore}::timestamptz order by claimed_at limit 50`)) as unknown as { rows: { id: string; type: string; attempts: number; claimed_at: string | Date }[] };
    const recent = (await this.db.execute(sql`select id, type, state, attempts, last_error, updated_at from outbox
      where last_error is not null and state in ('pending', 'dead') order by updated_at desc limit 20`)) as unknown as {
      rows: { id: string; type: string; state: string; attempts: number; last_error: string; updated_at: string | Date }[];
    };
    const o = oldest.rows[0];
    const oldestPending = o?.oldest_pending ? d(o.oldest_pending) : null;
    return {
      counts: byState.rows.map((r) => ({ type: r.type, state: r.state, count: Number(r.n) })),
      pendingDue: Number(o?.due ?? 0),
      oldestPendingAgeMs: oldestPending ? Math.max(0, now.getTime() - oldestPending.getTime()) : null,
      staleInProgress: stale.rows.map((r) => ({ id: r.id, type: r.type, attempts: r.attempts, claimedAt: d(r.claimed_at).toISOString() })),
      recentFailures: recent.rows.map((r) => ({ id: r.id, type: r.type, state: r.state, attempts: r.attempts, lastError: r.last_error, updatedAt: d(r.updated_at).toISOString() })),
    };
  }
}

export interface OutboxSummary {
  counts: { type: string; state: string; count: number }[];
  pendingDue: number;
  oldestPendingAgeMs: number | null;
  staleInProgress: { id: string; type: string; attempts: number; claimedAt: string }[];
  recentFailures: { id: string; type: string; state: string; attempts: number; lastError: string; updatedAt: string }[];
}
