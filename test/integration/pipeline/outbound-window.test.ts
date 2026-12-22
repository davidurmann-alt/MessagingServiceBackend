import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { sql } from 'drizzle-orm';
import { setup, CHAT } from './helpers.js';
import { OutboxRepo } from '../../../src/outbox/repo.js';
import { registerOutboundPipeline } from '../../../src/outbox/handlers/index.js';

let s: Awaited<ReturnType<typeof setup>>;
const waSends: { to: string; text: string }[] = [];
let waFail: (() => Error) | null = null;
// Capturing logger: records warn() payloads so we can assert sanitized Meta error logging.
const logs: Record<string, unknown>[] = [];
const testLogger = {
  warn: (o: Record<string, unknown>) => { logs.push(o); },
  info: () => {}, error: () => {}, debug: () => {}, trace: () => {}, fatal: () => {},
  child() { return testLogger; },
} as unknown as import('pino').Logger;
beforeAll(async () => {
  s = await setup();
  registerOutboundPipeline(s.registry, {
    db: s.h.db,
    outbox: s.outbox,
    gb: s.gb,
    telegram: s.telegram,
    agentChatId: CHAT,
    logger: testLogger,
    whatsapp: {
      send: async (m) => {
        if (waFail) throw waFail();
        waSends.push(m);
        return { providerMessageId: `wamid.out.${waSends.length}` };
      },
    },
  });
});
beforeEach(async () => {
  await s.reset();
  waSends.length = 0;
  waFail = null;
  logs.length = 0;
});
afterAll(async () => {
  await s.h.close();
});

const H = 3_600_000;
async function convo(lastInboundAgoMs: number | null): Promise<string> {
  const at = lastInboundAgoMs === null ? null : new Date(Date.now() - lastInboundAgoMs).toISOString();
  const r = await s.h.db.execute(
    sql`insert into conversations (brand, wa_phone, person_key, last_inbound_at, gb_conversation_id)
        values ('Himalayan Wonders', '15550100', 'k1', ${at}::timestamptz, 'gb-conv-1') returning id`,
  );
  return (r as unknown as { rows: { id: string }[] }).rows[0]!.id;
}
const send = (conversationId: string, key = 'wasend:tg:1:1') =>
  s.outbox.enqueue({
    type: 'wa_send_outbound',
    payload: { conversationId, text: 'Hi guest' },
    idempotencyKey: key,
  });

describe('H3: undelivered-reply notices reach the agent who wrote the reply', () => {
  const REPLIER = '777000'; // a second agent, NOT the configured primary chat (CHAT)
  const sendFrom = (conversationId: string, key: string) =>
    s.outbox.enqueue({ type: 'wa_send_outbound', payload: { conversationId, text: 'Hi guest', replyChatId: REPLIER }, idempotencyKey: key });

  it('expired window: the notice goes to the REPLYING agent, never the primary', async () => {
    const id = await convo(25 * H);
    await sendFrom(id, 'wasend:tg:777000:1');
    await s.drain(4);
    const notices = s.telegram.sends.filter((m) => /Reply not sent/.test(m.text));
    expect(notices.map((m) => String(m.chatId))).toEqual([REPLIER]);
    expect(s.telegram.sends.some((m) => String(m.chatId) === CHAT)).toBe(false);
    expect(waSends).toHaveLength(0);
  });

  it('permanent 4xx send failure: the replying agent is told the guest did NOT receive it (previously: nobody)', async () => {
    const id = await convo(1 * H);
    waFail = () => Object.assign(new Error('WhatsApp send failed: 400'), {
      status: 400, waError: { code: 131026, message: 'Message undeliverable' },
    });
    await sendFrom(id, 'wasend:tg:777000:2');
    await s.drain(4);
    const notice = s.telegram.sends.find((m) => String(m.chatId) === REPLIER);
    expect(notice?.text).toMatch(/Reply not sent .*WhatsApp rejected it \(#131026 Message undeliverable\)/);
    const [row] = await s.q("select status from messages where direction = 'outbound'");
    expect(row!.status).toBe('failed');
  });

  it('a notice that fails transiently is retried on its own — the failed reply is never re-sent', async () => {
    const id = await convo(25 * H);
    let flaky = true;
    const real = s.telegram.send.bind(s.telegram);
    s.telegram.send = async (chatId, text) => {
      if (flaky) { flaky = false; throw Object.assign(new Error('502'), { retryable: true }); }
      return real(chatId, text);
    };
    await sendFrom(id, 'wasend:tg:777000:3');
    await s.drain(6);
    s.telegram.send = real;
    expect(s.telegram.sends.filter((m) => /Reply not sent/.test(m.text))).toHaveLength(1);
    expect(await s.q("select * from outbox where type = 'gb_record_outbound'")).toHaveLength(1);
  });
});

describe('wa_send_outbound', () => {
  it('valid window: sends once, marks sent, enqueues gb record; re-run is idempotent', async () => {
    const id = await convo(1 * H);
    await send(id);
    await s.drain(4);
    expect(waSends).toEqual([{ to: '15550100', text: 'Hi guest' }]);
    const rows = await s.q("select * from messages where direction = 'outbound'");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe('sent');
    expect(rows[0]!.provider_message_id).toBe('wamid.out.1');
    expect(rows[0]!.gb_message_id).toMatch(/^gb-msg-/);
    expect(await s.q("select * from outbox where type = 'gb_record_outbound'")).toHaveLength(1);

    // re-run the same job: no second send, no second row
    await s.h.db.execute(sql`update outbox set state = 'pending' where type = 'wa_send_outbound'`);
    await s.drain(2);
    expect(waSends).toHaveLength(1);
    expect(await s.q("select * from messages where direction = 'outbound'")).toHaveLength(1);
  });

  it('expired window: no Meta call, failed row, gb record, exact agent notice', async () => {
    const id = await convo(25 * H);
    await send(id);
    await s.drain(4);
    expect(waSends).toHaveLength(0);
    const rows = await s.q("select * from messages where direction = 'outbound'");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe('failed');
    expect(rows[0]!.failure_reason).toBe('window_expired_no_template');
    expect(rows[0]!.gb_message_id).toMatch(/^gb-msg-/);
    const gbJob = (await s.q("select payload from outbox where type = 'gb_record_outbound'"))[0]!;
    expect(gbJob.payload).toMatchObject({ status: 'failed', failureReason: 'window_expired_no_template' });
    expect(s.telegram.sends).toEqual([
      {
        chatId: CHAT,
        text: '⛔ Reply not sent — the 24-hour WhatsApp window for 15550100 has expired and no approved template is available.',
      },
    ]);
  });

  it('expired when the guest never wrote (null last_inbound_at)', async () => {
    const id = await convo(null);
    await send(id);
    await s.drain(3);
    expect(waSends).toHaveLength(0);
    expect((await s.q("select status from messages where direction = 'outbound'"))[0]!.status).toBe('failed');
  });
});

describe('wa_send_outbound failure handling', () => {
  it('post-send commit is atomic: row sent + gb record together, so a retry after commit never re-sends', async () => {
    const id = await convo(1 * H);
    await send(id, 'k-imp1');
    await s.worker.runOnce(new Date(Date.now() + 3_600_000)); // send + atomic commit
    expect(waSends).toHaveLength(1);
    expect((await s.q("select status from messages where outbound_key = 'k-imp1'"))[0]!.status).toBe('sent');
    expect(await s.q("select * from outbox where type = 'gb_record_outbound'")).toHaveLength(1);
    // The job is redelivered after the commit (e.g. worker died before markSucceeded): the terminal row guards.
    await s.h.db.execute(sql`update outbox set state = 'pending' where type = 'wa_send_outbound'`);
    await s.drain(3);
    expect(waSends).toHaveLength(1);
    expect(await s.q("select * from outbox where type = 'gb_record_outbound'")).toHaveLength(1);
    expect((await s.q("select status, gb_message_id from messages where outbound_key = 'k-imp1'"))[0]!.gb_message_id).toMatch(/^gb-msg-/);
  });

  it('a failure inside the post-send transaction rolls back both writes together (no half state)', async () => {
    const id = await convo(1 * H);
    await send(id, 'k-imp1b');
    const orig = OutboxRepo.prototype.enqueue;
    OutboxRepo.prototype.enqueue = async function (this: OutboxRepo, job, exec) {
      if (job.type === 'gb_record_outbound') throw new Error('db blip');
      return orig.call(this, job, exec);
    };
    try {
      await s.worker.runOnce(new Date(Date.now() + 3_600_000));
    } finally {
      OutboxRepo.prototype.enqueue = orig;
    }
    // Atomic: the row was NOT marked sent without its GB record (residual external-send race is accepted at-least-once).
    expect((await s.q("select status from messages where outbound_key = 'k-imp1b'"))[0]!.status).toBe('pending');
    expect(await s.q("select * from outbox where type = 'gb_record_outbound'")).toHaveLength(0);
  });

  it('4xx send failure: row failed, gb record failed, no retry', async () => {
    const id = await convo(1 * H);
    await send(id, 'k-4xx');
    waFail = () => Object.assign(new Error('bad request'), { status: 400 });
    await s.drain(4);
    const rows = await s.q("select * from messages where outbound_key = 'k-4xx'");
    expect(rows[0]!.status).toBe('failed');
    expect(rows[0]!.failure_reason).toBe('send_failed_400');
    const gb = await s.q("select payload from outbox where type = 'gb_record_outbound'");
    expect(gb).toHaveLength(1);
    expect(gb[0]!.payload).toMatchObject({ status: 'failed', failureReason: 'send_failed_400' });
    const job = (await s.q("select state, attempts from outbox where type = 'wa_send_outbound'"))[0]!;
    expect(job.state).toBe('succeeded');
    expect(job.attempts).toBe(0);
  });

  it('4xx with structured Meta error: logs sanitized fields, redacts guest number, enriches failure_reason, no retry', async () => {
    const id = await convo(1 * H);
    await send(id, 'k-meta');
    waFail = () =>
      Object.assign(new Error('WhatsApp send failed: 400 {"error":{...}}'), {
        status: 400,
        waError: {
          status: 400,
          graphApiVersion: 'v21.0',
          phoneNumberId: '1302628199594276',
          messageType: 'text',
          code: 131030,
          message: '(#131030) Recipient phone number not in allowed list',
          type: 'OAuthException',
          errorSubcode: 2655007,
          // separator-formatted number: must still be fully redacted
          details: 'Recipient phone number not in allowed list: +91 62917 64011',
          fbtraceId: 'AxyzTRACE',
        },
      });
    await s.drain(4);

    // structured Meta fields were logged, tagged as terminal (not retryable)
    const log = logs.find((l) => l.event === 'whatsapp_send_failed')!;
    expect(log).toMatchObject({
      status: 400,
      code: 131030,
      type: 'OAuthException',
      graphApiVersion: 'v21.0',
      phoneNumberId: '1302628199594276',
      messageType: 'text',
      fbtraceId: 'AxyzTRACE',
      willRetry: false,
    });
    // separator-formatted guest phone number is redacted out of the logged details
    expect(String(log.details)).not.toContain('62917');
    expect(String(log.details)).not.toContain('64011');
    expect(String(log.details)).toContain('[redacted]');

    // durable failure_reason now carries Meta's real reason (code preserved)
    const row = (await s.q("select failure_reason from messages where outbound_key = 'k-meta'"))[0]!;
    expect(String(row.failure_reason)).toContain('send_failed_400');
    expect(String(row.failure_reason)).toContain('#131030');

    // behavior preserved: handled (job succeeded), not retried, and a failed GB record written
    const job = (await s.q("select state, attempts from outbox where type = 'wa_send_outbound'"))[0]!;
    expect(job.state).toBe('succeeded');
    expect(Number(job.attempts)).toBe(0);
    expect(await s.q("select 1 from outbox where type = 'gb_record_outbound'")).toHaveLength(1);
  });

  it('5xx / network failure: throws so the outbox retries; recovers when Meta recovers', async () => {
    const id = await convo(1 * H);
    await send(id, 'k-5xx');
    waFail = () => Object.assign(new Error('boom'), { status: 503 });
    await s.drain(1);
    let job = (await s.q("select state, attempts from outbox where type = 'wa_send_outbound'"))[0]!;
    expect(job.state).toBe('pending');
    expect(Number(job.attempts)).toBe(1);
    expect((await s.q("select status from messages where outbound_key = 'k-5xx'"))[0]!.status).toBe('pending');
    waFail = () => new Error('network down'); // no status
    await s.drain(1);
    job = (await s.q("select state, attempts from outbox where type = 'wa_send_outbound'"))[0]!;
    expect(Number(job.attempts)).toBe(2);
    waFail = null;
    await s.drain(4);
    expect(waSends).toHaveLength(1);
    expect((await s.q("select status from messages where outbound_key = 'k-5xx'"))[0]!.status).toBe('sent');
  });

  it('429 / 408 are retryable: not marked failed, retried with backoff, then delivered on recovery', async () => {
    const id = await convo(1 * H);
    await send(id, 'k-429');
    waFail = () => Object.assign(new Error('rate limited'), { status: 429 });
    await s.drain(1);
    let job = (await s.q("select state, attempts from outbox where type = 'wa_send_outbound'"))[0]!;
    expect(job.state).toBe('pending'); // retried, NOT dead/failed
    expect(Number(job.attempts)).toBe(1);
    // the message row stays pending (no failed terminal state) and no failed GB record was written
    expect((await s.q("select status from messages where outbound_key = 'k-429'"))[0]!.status).toBe('pending');
    expect(await s.q("select 1 from outbox where type = 'gb_record_outbound'")).toHaveLength(0);
    waFail = () => Object.assign(new Error('request timeout'), { status: 408 }); // 408 also retryable
    await s.drain(1);
    expect(Number((await s.q("select attempts from outbox where type = 'wa_send_outbound'"))[0]!.attempts)).toBe(2);
    waFail = null;
    await s.drain(4);
    expect(waSends).toHaveLength(1);
    expect((await s.q("select status from messages where outbound_key = 'k-429'"))[0]!.status).toBe('sent');
  });
});

describe('gb_record_outbound', () => {
  it('sets gb_message_id on the outbound row', async () => {
    const id = await convo(1 * H);
    await send(id, 'k-gb');
    await s.drain(4);
    expect((await s.q("select gb_message_id from messages where outbound_key = 'k-gb'"))[0]!.gb_message_id).toMatch(
      /^gb-msg-/,
    );
  });
});
