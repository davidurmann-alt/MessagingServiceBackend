import { describe, it, expect } from 'vitest';
import { TwilioWhatsAppSender, type TwilioMessagesClient } from '../../../../src/providers/whatsapp-twilio/sender.js';

function makeClient(impl: (opts: Record<string, unknown>) => Promise<{ sid?: string }>) {
  const calls: Record<string, unknown>[] = [];
  const client: TwilioMessagesClient = {
    messages: {
      create: async (opts) => {
        calls.push(opts as Record<string, unknown>);
        return impl(opts as Record<string, unknown>);
      },
    },
  };
  return { client, calls };
}

const FROM = 'whatsapp:+17853775983';

describe('TwilioWhatsAppSender.send', () => {
  it('sends with the explicit From, whatsapp:+<digits> To, and body; returns the Twilio sid', async () => {
    const { client, calls } = makeClient(async () => ({ sid: 'SMabc123' }));
    const sender = new TwilioWhatsAppSender({ accountSid: 'ACx', authToken: 'tok', from: FROM, client });
    const res = await sender.send({ to: '916291764011', text: 'hello there' });
    expect(res).toEqual({ providerMessageId: 'SMabc123' });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({ from: FROM, to: 'whatsapp:+916291764011', body: 'hello there' });
  });

  it('normalizes a formatted recipient to digits-only before prefixing whatsapp:+', async () => {
    const { client, calls } = makeClient(async () => ({ sid: 'SM1' }));
    const sender = new TwilioWhatsAppSender({ accountSid: 'ACx', authToken: 'tok', from: FROM, client });
    await sender.send({ to: '+91 (629) 176-4011', text: 'x' });
    expect(calls[0]!.to).toBe('whatsapp:+916291764011');
  });

  it('includes statusCallback when configured', async () => {
    const { client, calls } = makeClient(async () => ({ sid: 'SM1' }));
    const sender = new TwilioWhatsAppSender({
      accountSid: 'ACx',
      authToken: 'tok',
      from: FROM,
      statusCallback: 'https://h.example.com/webhooks/twilio/whatsapp/status',
      client,
    });
    await sender.send({ to: '916291764011', text: 'x' });
    expect(calls[0]!.statusCallback).toBe('https://h.example.com/webhooks/twilio/whatsapp/status');
  });

  it('maps a 4xx Twilio error to a non-retryable throwable (status + neutral sendError)', async () => {
    const { client } = makeClient(async () => {
      throw Object.assign(new Error('out of window'), {
        status: 400,
        code: 63016,
        moreInfo: 'https://www.twilio.com/docs/errors/63016',
      });
    });
    const sender = new TwilioWhatsAppSender({ accountSid: 'ACx', authToken: 'tok', from: FROM, client });
    await expect(sender.send({ to: '916291764011', text: 'x' })).rejects.toMatchObject({
      status: 400,
      sendError: { provider: 'twilio', status: 400, code: 63016, moreInfo: 'https://www.twilio.com/docs/errors/63016' },
    });
  });

  it('propagates a 5xx status so the outbox classifies it as retryable', async () => {
    const { client } = makeClient(async () => {
      throw Object.assign(new Error('twilio 500'), { status: 500, code: 20500 });
    });
    const sender = new TwilioWhatsAppSender({ accountSid: 'ACx', authToken: 'tok', from: FROM, client });
    await expect(sender.send({ to: '916291764011', text: 'x' })).rejects.toMatchObject({ status: 500 });
  });

  it('leaves status undefined for a network error (handler then retries)', async () => {
    const { client } = makeClient(async () => {
      throw new Error('socket hang up');
    });
    const sender = new TwilioWhatsAppSender({ accountSid: 'ACx', authToken: 'tok', from: FROM, client });
    await expect(sender.send({ to: '916291764011', text: 'x' })).rejects.toMatchObject({
      sendError: { provider: 'twilio' },
    });
    await expect(sender.send({ to: '916291764011', text: 'x' })).rejects.not.toHaveProperty('status');
  });
});
