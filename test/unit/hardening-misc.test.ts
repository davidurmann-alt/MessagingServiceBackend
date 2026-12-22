import { describe, it, expect, vi } from 'vitest';
import pino from 'pino';
import { loadConfig } from '../../src/config/env.js';
import { getDb, poolConfig } from '../../src/db/client.js';
import { createShutdown } from '../../src/lifecycle/shutdown.js';
import { parseArgs, run } from '../../src/ops/outbox-admin.js';
import { makeWaSendOutbound } from '../../src/outbox/handlers/wa-send-outbound.js';
import { DeferJobError } from '../../src/outbox/errors.js';
import { DELIVERY_TYPES } from '../../src/outbox/lanes.js';
import type { OutboxJob } from '../../src/outbox/repo.js';

const silent = pino({ level: 'silent' });

describe('config guard', () => {
  it('rejects a job timeout that is not below the visibility timeout (would cause concurrent double runs)', () => {
    expect(() => loadConfig({ DATABASE_URL: 'x', OUTBOX_JOB_TIMEOUT_MS: '120000', OUTBOX_VISIBILITY_TIMEOUT_MS: '120000' }))
      .toThrow(/OUTBOX_JOB_TIMEOUT_MS/);
  });
  it('defaults are production-safe without any new environment variables', () => {
    const c = loadConfig({ DATABASE_URL: 'x' });
    expect(c.OUTBOX_JOB_TIMEOUT_MS).toBeLessThan(c.OUTBOX_VISIBILITY_TIMEOUT_MS);
    expect(c.OUTBOX_DELIVERY_CONCURRENCY).toBe(1); // order-preserving delivery
    // review fix: GB identify is check-then-insert; concurrent identifies for a new guest duplicate leads
    expect(c.OUTBOX_GB_CONCURRENCY).toBe(1);
    expect(c.SHUTDOWN_GRACE_MS).toBeLessThan(30_000); // inside a typical 30s platform grace period
  });
});

describe('H4/H5: Postgres pool safety', () => {
  it('bounds connection, statement and idle-in-transaction time', () => {
    const c = poolConfig('postgres://u:p@h/db', { statementTimeoutMs: 15_000, connectionTimeoutMs: 5_000 });
    expect(c.connectionTimeoutMillis).toBe(5_000);
    expect(c.statement_timeout).toBe(15_000);
    expect(c.query_timeout).toBeGreaterThan(15_000);
    expect(c.idle_in_transaction_session_timeout).toBeGreaterThanOrEqual(30_000);
  });
  it('an idle client error on the pool is handled (no uncaught "error" event crashing the process)', async () => {
    const seen: string[] = [];
    // A pool is created lazily: no connection is attempted until a query runs.
    const handle = await getDb({ DATABASE_URL: 'postgres://u:p@127.0.0.1:1/none' }, { onPoolError: (e) => seen.push(e.message) });
    if (handle.driver !== 'pg') throw new Error('expected pg');
    expect(() => handle.raw.emit('error', new Error('terminating connection due to administrator command'))).not.toThrow();
    expect(seen).toEqual(['terminating connection due to administrator command']);
    await handle.close();
  });
});

describe('M1: shutdown never closes the DB under running work', () => {
  it('skips db.close() when the worker drain timed out', async () => {
    const close = vi.fn(async () => {});
    await createShutdown({ app: { close: async () => {} }, worker: { stop: async () => false }, db: { close }, logger: silent })();
    expect(close).not.toHaveBeenCalled();
  });
  it('closes the DB once the drain completed', async () => {
    const close = vi.fn(async () => {});
    await createShutdown({ app: { close: async () => {} }, worker: { stop: async () => true }, db: { close }, logger: silent })();
    expect(close).toHaveBeenCalledOnce();
  });
});

describe('lanes', () => {
  it('the delivery lane never contains a Guided Boost job type', () => {
    expect(DELIVERY_TYPES.filter((t) => t.startsWith('gb_'))).toEqual([]);
  });
});

describe('H7: operator CLI', () => {
  it('is a dry run unless --apply is given', () => {
    expect(parseArgs(['requeue', '--type', 'gb_record_inbound']).apply).toBe(false);
    expect(parseArgs(['requeue', '--type', 'gb_record_inbound', '--apply']).apply).toBe(true);
  });
  it('review fix: refuses an unscoped --apply (a blanket requeue could resend old guest replies)', () => {
    expect(() => parseArgs(['requeue', '--apply'])).toThrow(/needs a scope/);
    expect(parseArgs(['requeue']).apply).toBe(false); // an unscoped PREVIEW is still allowed
  });
  it('review fix: a --since sweep excludes time-sensitive types; naming one with --type includes it', async () => {
    const requeueDead = vi.fn(async (_f: { excludeTypes?: readonly string[]; type?: string }, _apply: boolean) => ({ matched: 0, requeued: 0 }));
    await run(parseArgs(['requeue', '--since', '2026-12-22T00:00:00Z', '--apply']), { requeueDead } as any);
    expect(requeueDead.mock.calls[0]![0].excludeTypes).toEqual(['wa_send_outbound', 'gb_claim', 'telegram_notify']);
    await run(parseArgs(['requeue', '--type', 'wa_send_outbound', '--apply']), { requeueDead } as any);
    expect(requeueDead.mock.calls[1]![0].excludeTypes).toBeUndefined();
    expect(requeueDead.mock.calls[1]![0].type).toBe('wa_send_outbound');
  });
  it('prune refuses to run without an explicit age', () => {
    expect(() => parseArgs(['prune'])).toThrow(/older-than-days/);
    expect(() => parseArgs(['prune', '--older-than-days', '0'])).toThrow();
  });
  it('rejects unknown options instead of guessing', () => {
    expect(() => parseArgs(['requeue', '--all'])).toThrow(/unknown option/);
  });
  it('reports what a dry run would do and changes nothing', async () => {
    const requeueDead = vi.fn(async (_f: unknown, apply: boolean) => ({ matched: 3, requeued: apply ? 3 : 0 }));
    const out = await run(parseArgs(['requeue', '--type', 'gb_identify']), { requeueDead } as any);
    expect(out).toMatch(/DRY RUN.*3 dead job\(s\) matched; 0 requeued/);
    expect(requeueDead.mock.calls[0]![1]).toBe(false);
  });
});

describe('M6: per-guest reply ordering in wa_send_outbound', () => {
  it('defers (no send, no retry budget) while an earlier reply to the same guest is unfinished', async () => {
    const send = vi.fn();
    const handler = makeWaSendOutbound({
      db: {} as any,
      conversations: { getById: vi.fn() } as any,
      messages: { insertOutboundIfNew: vi.fn(async () => ({ id: 'row', status: 'pending' })) } as any,
      outbox: { hasEarlierUnfinishedOutbound: vi.fn(async () => true) } as any,
      whatsapp: { send },
      telegram: { send: vi.fn(), editMessage: vi.fn() },
      agentChatId: '555',
    });
    const job = { id: 'j2', idempotencyKey: 'wasend:tg:1:2', createdAt: new Date(), attempts: 0,
      payload: { conversationId: 'c1', text: 'second', seqAt: new Date().toISOString() } } as unknown as OutboxJob;
    await expect(handler(job)).rejects.toBeInstanceOf(DeferJobError);
    expect(send).not.toHaveBeenCalled();
  });
});
