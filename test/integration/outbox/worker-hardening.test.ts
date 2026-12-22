import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { pino } from 'pino';
import { getDb, type DbHandle } from '../../../src/db/client.js';
import { runMigrations } from '../../../src/db/migrate.js';
import { OutboxRepo, RECLAIM_NOTE } from '../../../src/outbox/repo.js';
import { HandlerRegistry } from '../../../src/outbox/registry.js';
import { OutboxWorker, type OutboxWorkerOptions } from '../../../src/outbox/worker.js';
import { DeferJobError } from '../../../src/outbox/errors.js';
import { DELIVERY_LANE, GB_LANE } from '../../../src/outbox/lanes.js';
import { AlertThrottle } from '../../../src/alerting/throttle.js';
import { GuidedBoostHttpError } from '../../../src/guidedboost/client.js';

let h: DbHandle;
let repo: OutboxRepo;
const logger = pino({ level: 'silent' });
beforeAll(async () => {
  h = await getDb({ DATABASE_URL: 'memory://' });
  await runMigrations(h);
  repo = new OutboxRepo(h.db, 120_000);
});
beforeEach(async () => { await h.db.execute(sql`delete from outbox`); });
afterAll(async () => { await h.close(); });

const later = (ms: number) => new Date(Date.now() + ms);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function worker(registry: HandlerRegistry, over: Partial<OutboxWorkerOptions> = {}) {
  const alert = vi.fn(async (_t: string) => {});
  const w = new OutboxWorker({ repo, registry, alerter: { alert }, logger, maxAttempts: 3, backoffBaseMs: 1000, pollIntervalMs: 10, ...over });
  return { w, alert };
}

describe('H4: a hung handler cannot stall the worker', () => {
  it('times the job out (retry later) and still runs the next job in the same pass', async () => {
    const reg = new HandlerRegistry();
    let second = false;
    reg.register('relay_to_telegram', async (j) => {
      if ((j.payload as { hang?: boolean }).hang) await new Promise(() => {}); // never resolves
      second = true;
    });
    const { w } = worker(reg, { jobTimeoutMs: 100 });
    const hung = await repo.enqueue({ type: 'relay_to_telegram', payload: { hang: true } });
    await repo.enqueue({ type: 'relay_to_telegram', payload: {} });
    const t0 = Date.now();
    await w.runOnce(later(1000));
    expect(Date.now() - t0).toBeLessThan(3000); // the pass finished despite the hung handler
    expect(second).toBe(true);
    const j = (await repo.getById(hung.id))!;
    expect(j.state).toBe('pending');
    expect(j.lastError).toMatch(/timed out/);
    // retried no sooner than another job budget, so the abandoned run can finish first
    expect(j.nextAttemptAt.getTime()).toBeGreaterThanOrEqual(Date.now() + 50);
  });

  it('heartbeat: a running worker is healthy; one that stops making progress is reported unhealthy', async () => {
    const reg = new HandlerRegistry();
    const { w } = worker(reg, { jobTimeoutMs: 100, pollIntervalMs: 10 });
    expect(w.health().healthy).toBe(false); // never started -> not ready
    w.start();
    await sleep(50);
    expect(w.health().healthy).toBe(true);
    // Far in the future with no progress recorded -> stale.
    expect(w.health(Date.now() + w.health().staleAfterMs + 1).healthy).toBe(false);
    await w.stop();
    expect(w.health().healthy).toBe(false);
  });
});

describe('review fix: heartbeat reflects real progress', () => {
  it('a lane whose claim fails on every pass goes stale (it no longer refreshes its heartbeat while doing nothing)', async () => {
    const failingRepo = { claimDue: async () => { throw new Error('lock timeout'); } } as unknown as OutboxRepo;
    const w = new OutboxWorker({ repo: failingRepo, registry: new HandlerRegistry(), alerter: { alert: async () => {} }, logger, maxAttempts: 3, backoffBaseMs: 1000, pollIntervalMs: 5 });
    w.start();
    const atStart = w.health().lastProgressAt;
    await sleep(80); // many failing passes
    expect(w.health().lastProgressAt).toBe(atStart); // previously advanced on every failing pass
    expect(w.health(Date.now() + w.health().staleAfterMs).healthy).toBe(false);
    await w.stop();
  });
});

describe('review fix: crash diagnostics are preserved', () => {
  it('a reclaim keeps the previous error (not overwritten) and does not nest notes on repeated reclaims', async () => {
    const { id } = await repo.enqueue({ type: 'relay_to_telegram', payload: {} });
    await h.db.execute(sql`update outbox set state = 'in_progress', last_error = 'Telegram sendMessage failed: 502 Bad Gateway',
      claimed_at = now() - interval '10 minutes' where id = ${id}`);
    await repo.claimDue(10, new Date());
    const once = (await repo.getById(id))!.lastError!;
    expect(once).toBe(`${RECLAIM_NOTE}; previous: Telegram sendMessage failed: 502 Bad Gateway`);
    await h.db.execute(sql`update outbox set claimed_at = now() - interval '10 minutes' where id = ${id}`);
    await repo.claimDue(10, new Date());
    expect((await repo.getById(id))!.lastError).toBe(once); // second reclaim: unchanged, original kept
  });
});

describe('M1: graceful shutdown', () => {
  it('stop() mid-batch finishes the running job and hands unstarted claims straight back (no 2-minute stall)', async () => {
    const reg = new HandlerRegistry();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let ran = 0;
    reg.register('relay_to_telegram', async () => { ran += 1; await gate; });
    const { w } = worker(reg, { batchSize: 3, concurrency: 1 });
    const ids = [
      (await repo.enqueue({ type: 'relay_to_telegram', payload: { n: 1 } })).id,
      (await repo.enqueue({ type: 'relay_to_telegram', payload: { n: 2 } })).id,
      (await repo.enqueue({ type: 'relay_to_telegram', payload: { n: 3 } })).id,
    ];
    w.start();
    await vi.waitFor(() => expect(ran).toBe(1));
    const stopping = w.stop();
    release();
    expect(await stopping).toBe(true); // drained
    expect(ran).toBe(1); // nothing new started after stop()
    const states = await Promise.all(ids.map((id) => repo.getById(id)));
    expect(states.filter((j) => j!.state === 'succeeded')).toHaveLength(1);
    const back = states.filter((j) => j!.state === 'pending');
    expect(back).toHaveLength(2); // released immediately, not stuck in_progress
    expect(back.every((j) => j!.attempts === 0 && j!.claimedAt === null)).toBe(true); // no attempt consumed
  });

  it('stop() reports false when the grace period ends with a handler still running', async () => {
    const reg = new HandlerRegistry();
    let started = false;
    reg.register('relay_to_telegram', async () => { started = true; await new Promise(() => {}); });
    const { w } = worker(reg, { stopTimeoutMs: 50, jobTimeoutMs: 60_000 });
    await repo.enqueue({ type: 'relay_to_telegram', payload: {} });
    w.start();
    await vi.waitFor(() => expect(started).toBe(true));
    expect(await w.stop()).toBe(false); // caller must NOT close the DB under it
  });
});

describe('M5: poison jobs', () => {
  it('a reclaim after a crash counts as an attempt, and a job reclaimed past the budget is dead-lettered', async () => {
    const reg = new HandlerRegistry();
    const handler = vi.fn(async () => {});
    reg.register('relay_to_telegram', handler);
    const { w, alert } = worker(reg, { maxAttempts: 3 });
    const { id } = await repo.enqueue({ type: 'relay_to_telegram', payload: {} });
    // A process that dies mid-handler leaves the job in_progress with a claim older than the timeout.
    const crashed = () => h.db.execute(sql`update outbox set state = 'in_progress', claimed_at = now() - interval '10 minutes' where id = ${id}`);
    await crashed();
    const [first] = await repo.claimDue(10, new Date());
    expect(first!.attempts).toBe(1); // previously stayed 0 forever
    expect(first!.lastError).toBe(RECLAIM_NOTE);
    // Two more crashes on reclaim: the third reclaim brings it to the budget of 3.
    await crashed();
    await repo.claimDue(10, new Date()); // attempts 2
    await crashed();
    await w.runOnce(new Date()); // reclaimed -> attempts 3 = max -> dead, handler NOT run again
    const j = (await repo.getById(id))!;
    expect(j.state).toBe('dead');
    expect(handler).not.toHaveBeenCalled();
    expect(alert).toHaveBeenCalledTimes(1);
  });
});

describe('M2: delivery is isolated from slow Guided Boost', () => {
  it('a lane claims only its own job types', async () => {
    await repo.enqueue({ type: 'gb_identify', payload: {} });
    await repo.enqueue({ type: 'relay_to_telegram', payload: {} });
    const d = await repo.claimDue(10, later(1000), DELIVERY_LANE);
    expect(d.map((j) => j.type)).toEqual(['relay_to_telegram']);
    const g = await repo.claimDue(10, later(1000), GB_LANE);
    expect(g.map((j) => j.type)).toEqual(['gb_identify']);
  });

  it('while GB calls hang, guest relays are still delivered promptly', async () => {
    const reg = new HandlerRegistry();
    const delivered: number[] = [];
    let gbUp!: () => void;
    const gbOutage = new Promise<void>((r) => (gbUp = r));
    reg.register('gb_identify', async () => { await gbOutage; }); // GB hangs until the test ends the outage
    reg.register('relay_to_telegram', async () => { delivered.push(Date.now()); });
    const gbW = worker(reg, { lane: GB_LANE, jobTimeoutMs: 30_000, concurrency: 2, batchSize: 2 }).w;
    const delW = worker(reg, { lane: DELIVERY_LANE }).w;
    for (let i = 0; i < 4; i++) await repo.enqueue({ type: 'gb_identify', payload: { i } });
    const t0 = Date.now();
    for (let i = 0; i < 3; i++) await repo.enqueue({ type: 'relay_to_telegram', payload: { i } });
    gbW.start();
    delW.start();
    await vi.waitFor(() => expect(delivered).toHaveLength(3), { timeout: 2000 });
    // Delivered while every GB slot is still hung: before the lanes, these would queue behind GB calls.
    expect(Math.max(...delivered) - t0).toBeLessThan(1500);
    await delW.stop();
    gbUp(); // end the outage so the GB lane drains cleanly
    expect(await gbW.stop()).toBe(true);
  });

  it('bounded concurrency: a lane runs up to N jobs at once, never more', async () => {
    const reg = new HandlerRegistry();
    let active = 0;
    let peak = 0;
    reg.register('gb_record_inbound', async () => {
      active += 1; peak = Math.max(peak, active);
      await sleep(40);
      active -= 1;
    });
    const { w } = worker(reg, { lane: GB_LANE, concurrency: 3, batchSize: 6 });
    for (let i = 0; i < 6; i++) await repo.enqueue({ type: 'gb_record_inbound', payload: { i } });
    await w.runOnce(later(1000));
    expect(peak).toBe(3);
  });
});

describe('H7: operational incidents pause instead of dead-lettering', () => {
  it('a revoked GB key pauses every job (no attempt used) and raises ONE alert, not one per job', async () => {
    const reg = new HandlerRegistry();
    reg.register('gb_record_inbound', async () => {
      throw new GuidedBoostHttpError(401, 'Guided Boost POST /api/messaging/messages failed: 401', false, { error: 'Unauthorized' }, 'guided_boost_auth');
    });
    const throttle = new AlertThrottle(60_000);
    const { w, alert } = worker(reg, { incidentRetryMs: 300_000, alertThrottle: throttle, maxAttempts: 2 });
    const ids = [];
    for (let i = 0; i < 5; i++) ids.push((await repo.enqueue({ type: 'gb_record_inbound', payload: { i } })).id);
    await w.runOnce(later(1000));
    const jobs = await Promise.all(ids.map((id) => repo.getById(id)));
    expect(jobs.every((j) => j!.state === 'pending' && j!.attempts === 0)).toBe(true); // kept, budget intact
    expect(jobs.every((j) => j!.nextAttemptAt.getTime() > Date.now() + 200_000)).toBe(true);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0]![0]).toMatch(/guided_boost_auth/);
  });

  it('a genuinely invalid payload (400) still dead-letters immediately', async () => {
    const reg = new HandlerRegistry();
    reg.register('gb_record_inbound', async () => { throw new GuidedBoostHttpError(400, 'bad body', false, { error: 'conversation_id required' }); });
    const { w } = worker(reg);
    const { id } = await repo.enqueue({ type: 'gb_record_inbound', payload: {} });
    await w.runOnce(later(1000));
    expect((await repo.getById(id))!.state).toBe('dead');
  });

  it('dead-letter alerts are throttled per type, and the suppressed count is reported', async () => {
    const t = new AlertThrottle(60_000);
    expect(t.admit('dead:x', 'a')).toBe('a');
    expect(t.admit('dead:x', 'b')).toBeNull();
    expect(t.admit('dead:x', 'c')).toBeNull();
    expect(t.admit('dead:y', 'd')).toBe('d'); // a different type is not suppressed
    const later2 = new AlertThrottle(1, (() => { let n = 0; return () => (n += 10); })());
    later2.admit('k', 'first');
    expect(later2.admit('k', 'again')).toBe('again'); // window passed
  });

  it('review fix: a sweep requeue can exclude time-sensitive guest-facing types', async () => {
    const send = await repo.enqueue({ type: 'wa_send_outbound', payload: {} });
    const rec = await repo.enqueue({ type: 'gb_record_inbound', payload: {} });
    await repo.markDead(send.id, 'x');
    await repo.markDead(rec.id, 'y');
    const r = await repo.requeueDead({ since: new Date(Date.now() - 60_000), limit: 100, excludeTypes: ['wa_send_outbound', 'gb_claim', 'telegram_notify'] }, true);
    expect(r).toEqual({ matched: 1, requeued: 1 });
    expect((await repo.getById(send.id))!.state).toBe('dead'); // an old guest reply is NOT resurrected
    expect((await repo.getById(rec.id))!.state).toBe('pending');
  });

  it('operator requeue: dead jobs back to pending with a fresh budget (dry-run changes nothing)', async () => {
    const a = await repo.enqueue({ type: 'gb_record_inbound', payload: {} });
    const b = await repo.enqueue({ type: 'gb_identify', payload: {} });
    await repo.markDead(a.id, 'Guided Boost ... 401');
    await repo.markDead(b.id, 'other');
    expect(await repo.requeueDead({ type: 'gb_record_inbound', limit: 100 }, false)).toEqual({ matched: 1, requeued: 0 });
    expect((await repo.getById(a.id))!.state).toBe('dead');
    expect(await repo.requeueDead({ type: 'gb_record_inbound', limit: 100 }, true)).toEqual({ matched: 1, requeued: 1 });
    const ja = (await repo.getById(a.id))!;
    expect(ja.state).toBe('pending');
    expect(ja.attempts).toBe(0);
    expect(ja.lastError).toMatch(/^requeued by operator; was: Guided Boost/);
    expect((await repo.getById(b.id))!.state).toBe('dead'); // filtered out by type
  });
});

describe('retry timing', () => {
  it('honours a provider retry_after (e.g. Telegram 429)', async () => {
    const reg = new HandlerRegistry();
    reg.register('relay_to_telegram', async () => { throw Object.assign(new Error('429'), { retryAfterMs: 120_000 }); });
    const { w } = worker(reg);
    const { id } = await repo.enqueue({ type: 'relay_to_telegram', payload: {} });
    await w.runOnce(new Date());
    expect((await repo.getById(id))!.nextAttemptAt.getTime()).toBeGreaterThanOrEqual(Date.now() + 110_000);
  });

  it('L5: backoff is computed from the current time, not a stale pass start', async () => {
    const reg = new HandlerRegistry();
    reg.register('relay_to_telegram', async () => { throw new Error('boom'); });
    const { w } = worker(reg);
    const stale = new Date(Date.now() - 60 * 60_000); // a pass that started an hour ago
    const { id } = await repo.enqueue({ type: 'relay_to_telegram', payload: {}, nextAttemptAt: new Date(stale.getTime() - 1000) });
    await w.runOnce(stale);
    // Old behaviour: stale + backoff = still an hour in the past (instantly re-due). Now: in the future.
    expect((await repo.getById(id))!.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
  });

  it('a deferral reschedules without consuming an attempt', async () => {
    const reg = new HandlerRegistry();
    reg.register('wa_send_outbound', async () => { throw new DeferJobError(5_000, 'waiting for an earlier reply'); });
    const { w } = worker(reg, { maxAttempts: 1 }); // even a budget of 1 is not consumed
    const { id } = await repo.enqueue({ type: 'wa_send_outbound', payload: {} });
    await w.runOnce(new Date());
    const j = (await repo.getById(id))!;
    expect(j.state).toBe('pending');
    expect(j.attempts).toBe(0);
  });
});

describe('M6: per-guest outbound ordering query', () => {
  it('sees an earlier unfinished claim/send for the same guest, ignores other guests and finished work', async () => {
    const t = (s: number) => new Date(Date.UTC(2026, 11, 22, 10, 0, s));
    const early = await repo.enqueue({ type: 'gb_claim', payload: { conversationId: 'c1' } });
    await h.db.execute(sql`update outbox set created_at = ${t(1).toISOString()}::timestamptz where id = ${early.id}`);
    const mine = await repo.enqueue({ type: 'wa_send_outbound', payload: { conversationId: 'c1', seqAt: t(5).toISOString() } });
    await repo.enqueue({ type: 'gb_claim', payload: { conversationId: 'OTHER' } });
    expect(await repo.hasEarlierUnfinishedOutbound('c1', t(5), mine.id)).toBe(true);
    expect(await repo.hasEarlierUnfinishedOutbound('c1', t(0), mine.id)).toBe(false); // nothing before
    await repo.markSucceeded(early.id);
    expect(await repo.hasEarlierUnfinishedOutbound('c1', t(5), mine.id)).toBe(false); // finished work doesn't block
  });
});
