import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { pino } from 'pino';
import { getDb, type DbHandle } from '../../../src/db/client.js';
import { runMigrations } from '../../../src/db/migrate.js';
import { OutboxRepo } from '../../../src/outbox/repo.js';
import { HandlerRegistry } from '../../../src/outbox/registry.js';
import { OutboxWorker } from '../../../src/outbox/worker.js';
import { TelegramAlerter } from '../../../src/alerting/telegram-alerter.js';

let h: DbHandle;
let repo: OutboxRepo;
const logger = pino({ level: 'silent' });
beforeAll(async () => {
  h = await getDb({ DATABASE_URL: 'memory://' });
  await runMigrations(h);
  repo = new OutboxRepo(h.db);
});
beforeEach(async () => {
  await h.db.execute(sql`delete from outbox`);
});
afterAll(async () => {
  await h.close();
});

const future = (ms: number) => new Date(Date.now() + ms);
function make(registry: HandlerRegistry, alert = vi.fn(async (_t: string) => {}), pollIntervalMs = 10) {
  const worker = new OutboxWorker({
    repo,
    registry,
    alerter: { alert },
    logger,
    maxAttempts: 3,
    backoffBaseMs: 1000,
    pollIntervalMs,
  });
  return { worker, alert };
}

describe('OutboxWorker', () => {
  it('retries a handler that throws once, then succeeds', async () => {
    const reg = new HandlerRegistry();
    let calls = 0;
    reg.register('relay_to_telegram', async () => {
      if (++calls === 1) throw new Error('boom');
    });
    const { worker } = make(reg);
    const { id } = await repo.enqueue({ type: 'relay_to_telegram', payload: {} });
    expect(await worker.runOnce(future(1000))).toBe(1);
    let job = await repo.getById(id);
    expect(job!.state).toBe('pending');
    expect(job!.attempts).toBe(1);
    expect(await worker.runOnce(future(1000))).toBe(0); // backoff not yet due
    expect(await worker.runOnce(future(10 * 60_000))).toBe(1);
    job = await repo.getById(id);
    expect(job!.state).toBe('succeeded');
    expect(calls).toBe(2);
  });

  it('dead-letters after max attempts and alerts exactly once', async () => {
    const reg = new HandlerRegistry();
    reg.register('relay_to_telegram', async () => {
      throw new Error('always');
    });
    const { worker, alert } = make(reg);
    const { id } = await repo.enqueue({ type: 'relay_to_telegram', payload: {} });
    for (let i = 1; i <= 5; i++) await worker.runOnce(future(i * 10 * 60_000));
    const job = await repo.getById(id);
    expect(job!.state).toBe('dead');
    expect(job!.attempts).toBe(3); // final attempt is counted
    expect(job!.lastError).toBe('always');
    expect(alert).toHaveBeenCalledTimes(1);
  });

  it('dead-letters immediately and alerts when error.retryable === false', async () => {
    const reg = new HandlerRegistry();
    let calls = 0;
    reg.register('relay_to_telegram', async () => {
      calls++;
      throw Object.assign(new Error('GB 400 https://secret.example/x'), { retryable: false });
    });
    const { worker, alert } = make(reg);
    const { id } = await repo.enqueue({ type: 'relay_to_telegram', payload: {} });
    await worker.runOnce(future(1000));
    const job = await repo.getById(id);
    expect(job!.state).toBe('dead');
    expect(job!.attempts).toBe(1);
    expect(calls).toBe(1);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0]![0]).not.toContain('secret.example');
  });

  it('dead-letters an unknown type without retry', async () => {
    const { worker, alert } = make(new HandlerRegistry());
    const { id } = await repo.enqueue({ type: 'gb_identify', payload: {} });
    await worker.runOnce(future(1000));
    const job = await repo.getById(id);
    expect(job!.state).toBe('dead');
    expect(job!.lastError).toBe('no handler for type gb_identify');
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0]![0]).toContain('gb_identify');
  });

  it('truncates and scrubs the alert text', async () => {
    const reg = new HandlerRegistry();
    reg.register('relay_to_telegram', async () => {
      throw new Error(
        'fetch https://api.telegram.org/bot123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ012345/sendMessage failed ' + 'x'.repeat(2000),
      );
    });
    const { worker, alert } = make(reg);
    await repo.enqueue({ type: 'relay_to_telegram', payload: {} });
    for (let i = 1; i <= 5; i++) await worker.runOnce(future(i * 10 * 60_000));
    const text = alert.mock.calls[0]![0];
    expect(text.length).toBeLessThanOrEqual(500);
    expect(text).not.toContain('https://');
    expect(text).not.toContain('ABCDEFGHIJKLMNOPQRSTUVWXYZ012345');
  });

  it('redacts guest phone numbers (incl. separators) from the dead-letter alert', async () => {
    const reg = new HandlerRegistry();
    reg.register('wa_send_outbound', async () => {
      throw new Error('WhatsApp send failed: 503 recipient +91 62917 64011 unavailable (also 916291764011)');
    });
    const { worker, alert } = make(reg);
    await repo.enqueue({ type: 'wa_send_outbound', payload: {} });
    for (let i = 1; i <= 5; i++) await worker.runOnce(future(i * 10 * 60_000));
    const text = alert.mock.calls[0]![0];
    expect(text).toContain('[redacted]');
    expect(text).not.toContain('62917');
    expect(text).not.toContain('64011');
    expect(text).not.toContain('916291764011');
  });

  it('a hung alert does not block the batch', async () => {
    const reg = new HandlerRegistry();
    reg.register('relay_to_telegram', async () => {
      throw new Error('always');
    });
    const worker = new OutboxWorker({
      repo,
      registry: reg,
      alerter: { alert: () => new Promise<void>(() => {}) },
      logger,
      maxAttempts: 1,
      backoffBaseMs: 1000,
      pollIntervalMs: 10,
      alertTimeoutMs: 50,
    });
    const { id } = await repo.enqueue({ type: 'relay_to_telegram', payload: {} });
    const t0 = Date.now();
    await worker.runOnce(future(1000));
    expect(Date.now() - t0).toBeLessThan(2000);
    expect((await repo.getById(id))!.state).toBe('dead');
  });

  it('stop() gives up after the drain timeout', async () => {
    const reg = new HandlerRegistry();
    let started = 0;
    reg.register('relay_to_telegram', async () => {
      started++;
      await new Promise(() => {});
    });
    const worker = new OutboxWorker({
      repo,
      registry: reg,
      alerter: { alert: async () => {} },
      logger,
      maxAttempts: 3,
      backoffBaseMs: 1000,
      pollIntervalMs: 10,
      stopTimeoutMs: 100,
    });
    await repo.enqueue({ type: 'relay_to_telegram', payload: {} });
    worker.start();
    await vi.waitFor(() => expect(started).toBe(1));
    const t0 = Date.now();
    await worker.stop();
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it('isolates a failing job from the rest of the batch', async () => {
    const reg = new HandlerRegistry();
    reg.register('relay_to_telegram', async (j) => {
      if ((j.payload as { bad?: boolean }).bad) throw new Error('x');
    });
    const { worker } = make(reg);
    await repo.enqueue({ type: 'relay_to_telegram', payload: { bad: true } });
    const ok = await repo.enqueue({ type: 'relay_to_telegram', payload: {} });
    await worker.runOnce(future(1000));
    expect((await repo.getById(ok.id))!.state).toBe('succeeded');
  });

  it('stop() drains in-flight work and halts polling', async () => {
    const reg = new HandlerRegistry();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started = 0;
    reg.register('relay_to_telegram', async () => {
      started++;
      await gate;
    });
    const { worker } = make(reg);
    const { id } = await repo.enqueue({ type: 'relay_to_telegram', payload: {} });
    worker.start();
    await vi.waitFor(() => expect(started).toBe(1));
    let stopped = false;
    const p = worker.stop().then(() => {
      stopped = true;
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(stopped).toBe(false); // still draining
    release();
    await p;
    expect((await repo.getById(id))!.state).toBe('succeeded');
    await repo.enqueue({ type: 'relay_to_telegram', payload: {} });
    await new Promise((r) => setTimeout(r, 80));
    expect(started).toBe(1); // no processing after stop
  });
});

describe('TelegramAlerter', () => {
  it('sends directly to the agent chat', async () => {
    const send = vi.fn(async (_c: string, _t: string) => ({}));
    await new TelegramAlerter({ send }, '42').alert('hi');
    expect(send).toHaveBeenCalledWith('42', 'hi');
  });
});
