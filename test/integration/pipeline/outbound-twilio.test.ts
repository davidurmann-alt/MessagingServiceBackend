import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { sql } from 'drizzle-orm';
import { setup, CHAT } from './helpers.js';
import { registerOutboundPipeline } from '../../../src/outbox/handlers/index.js';
import { TwilioWhatsAppSender } from '../../../src/providers/whatsapp-twilio/sender.js';

let s: Awaited<ReturnType<typeof setup>>;
const calls: Record<string, unknown>[] = [];
let createImpl: (opts: Record<string, unknown>) => Promise<{ sid?: string }>;

const STATUS_CB = 'https://public.example.com/webhooks/twilio/whatsapp/status';

beforeAll(async () => {
  s = await setup();
  const client = {
    messages: {
      create: async (opts: { from: string; to: string; body: string; statusCallback?: string }) => {
        calls.push(opts as unknown as Record<string, unknown>);
        return createImpl(opts as unknown as Record<string, unknown>);
      },
    },
  };
  registerOutboundPipeline(s.registry, {
    db: s.h.db,
    outbox: s.outbox,
    gb: s.gb,
    telegram: s.telegram,
    agentChatId: CHAT,
    whatsapp: new TwilioWhatsAppSender({
      accountSid: 'ACtest',
      authToken: 'tok',
      from: 'whatsapp:+17853775983',
      statusCallback: STATUS_CB,
      client,
    }),
  });
});
beforeEach(async () => {
  await s.reset();
  calls.length = 0;
  createImpl = async () => ({ sid: 'SMsent1' });
});
afterAll(async () => {
  await s.h.close();
});

const H = 3_600_000;
async function convo(lastInboundAgoMs: number): Promise<string> {
  const at = new Date(Date.now() - lastInboundAgoMs).toISOString();
  const r = await s.h.db.execute(
    sql`insert into conversations (brand, wa_phone, person_key, last_inbound_at, gb_conversation_id)
        values ('Himalayan Wonders', '15550100', 'k1', ${at}::timestamptz, 'gb-conv-1') returning id`,
  );
  return (r as unknown as { rows: { id: string }[] }).rows[0]!.id;
}
const send = (conversationId: string, key = 'wasend:tg:1:1') =>
  s.outbox.enqueue({ type: 'wa_send_outbound', payload: { conversationId, text: 'Hi guest' }, idempotencyKey: key });

describe('wa_send_outbound via Twilio', () => {
  it('sends through the Twilio sender, marks sent with the Twilio sid, and records to GB', async () => {
    const id = await convo(1 * H);
    await send(id, 'k-tw-ok');
    await s.drain(4);

    expect(calls).toEqual([
      { from: 'whatsapp:+17853775983', to: 'whatsapp:+15550100', body: 'Hi guest', statusCallback: STATUS_CB },
    ]);
    const row = (await s.q("select * from messages where outbound_key = 'k-tw-ok'"))[0]!;
    expect(row.status).toBe('sent');
    expect(row.provider_message_id).toBe('SMsent1');
    expect(row.gb_message_id).toMatch(/^gb-msg-/);
    expect(await s.q("select * from outbox where type = 'gb_record_outbound'")).toHaveLength(1);
  });

  it('is idempotent: re-running the job does not re-send', async () => {
    const id = await convo(1 * H);
    await send(id, 'k-tw-idem');
    await s.drain(4);
    await s.h.db.execute(sql`update outbox set state = 'pending' where type = 'wa_send_outbound'`);
    await s.drain(2);
    expect(calls).toHaveLength(1);
  });

  it('permanent 4xx (e.g. 63016 out-of-window): marks failed with Twilio code, records failed GB, no retry', async () => {
    const id = await convo(1 * H);
    await send(id, 'k-tw-4xx');
    createImpl = async () => {
      throw Object.assign(new Error('out of window'), { status: 400, code: 63016, message: 'freeform outside window' });
    };
    await s.drain(4);

    const row = (await s.q("select * from messages where outbound_key = 'k-tw-4xx'"))[0]!;
    expect(row.status).toBe('failed');
    expect(String(row.failure_reason)).toContain('send_failed_400');
    expect(String(row.failure_reason)).toContain('#63016');
    const job = (await s.q("select state, attempts from outbox where type = 'wa_send_outbound'"))[0]!;
    expect(job.state).toBe('succeeded');
    expect(Number(job.attempts)).toBe(0);
    const gb = await s.q("select payload from outbox where type = 'gb_record_outbound'");
    expect(gb).toHaveLength(1);
    expect(gb[0]!.payload).toMatchObject({ status: 'failed' });
  });

  it('transient 5xx: throws so the outbox retries, then delivers on recovery', async () => {
    const id = await convo(1 * H);
    await send(id, 'k-tw-5xx');
    createImpl = async () => {
      throw Object.assign(new Error('twilio 500'), { status: 500, code: 20500 });
    };
    await s.drain(1);
    let job = (await s.q("select state, attempts from outbox where type = 'wa_send_outbound'"))[0]!;
    expect(job.state).toBe('pending');
    expect(Number(job.attempts)).toBe(1);
    expect((await s.q("select status from messages where outbound_key = 'k-tw-5xx'"))[0]!.status).toBe('pending');

    createImpl = async () => ({ sid: 'SMrecovered' });
    await s.drain(4);
    const row = (await s.q("select status, provider_message_id from messages where outbound_key = 'k-tw-5xx'"))[0]!;
    expect(row.status).toBe('sent');
    expect(row.provider_message_id).toBe('SMrecovered');
  });
});
