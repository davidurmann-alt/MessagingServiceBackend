import twilio from 'twilio';
import type { OutboundMessage, ProviderSendError, SendResult } from '../provider.types.js';
import type { WaSender } from '../../outbox/handlers/wa-send-outbound.js';

/** The slice of the Twilio REST client this sender uses (injectable for tests). */
export interface TwilioMessagesClient {
  messages: {
    create(opts: {
      from: string;
      to: string;
      body: string;
      statusCallback?: string;
    }): Promise<{ sid?: string }>;
  };
}

export interface TwilioWhatsAppSenderOptions {
  accountSid: string;
  authToken: string;
  /** Explicit WhatsApp sender address, e.g. `whatsapp:+17853775983` (no Messaging Service SID). */
  from: string;
  /** Absolute URL Twilio should POST delivery status callbacks to (optional). */
  statusCallback?: string;
  /** Injected client for tests; defaults to a real Twilio REST client. */
  client?: TwilioMessagesClient;
}

/**
 * Twilio WhatsApp outbound sender. Implements the same `WaSender` seam the Meta provider uses, so the
 * outbox handler, idempotency, retry/dead-letter, and Guided Boost recording are all unchanged.
 *
 * On failure it throws an Error carrying a numeric `status` (so the existing retry classifier works
 * identically) plus a provider-neutral `sendError` (for sanitized logging + durable failure reason).
 * The auth token is never logged or attached to the error.
 */
export class TwilioWhatsAppSender implements WaSender {
  private readonly client: TwilioMessagesClient;
  private readonly from: string;
  private readonly statusCallback?: string;

  constructor(opts: TwilioWhatsAppSenderOptions) {
    this.client = opts.client ?? (twilio(opts.accountSid, opts.authToken) as unknown as TwilioMessagesClient);
    this.from = opts.from;
    this.statusCallback = opts.statusCallback;
  }

  async send(msg: OutboundMessage): Promise<SendResult> {
    // `msg.to` is bare digits (normalized wa_id); Twilio needs the `whatsapp:+<E.164>` form.
    const digits = String(msg.to).replace(/\D/g, '');
    try {
      const res = await this.client.messages.create({
        from: this.from,
        to: `whatsapp:+${digits}`,
        body: msg.text,
        ...(this.statusCallback ? { statusCallback: this.statusCallback } : {}),
      });
      if (!res?.sid) throw new Error('twilio send: no message sid in response');
      return { providerMessageId: res.sid };
    } catch (err) {
      throw this.toThrowable(err);
    }
  }

  /** Normalize a Twilio RestException (or any thrown value) into the provider-neutral error shape. */
  private toThrowable(err: unknown): Error {
    const e = (err ?? {}) as { status?: unknown; code?: unknown; message?: unknown; moreInfo?: unknown };
    const status = typeof e.status === 'number' ? e.status : undefined;
    const code =
      typeof e.code === 'number' || typeof e.code === 'string' ? (e.code as number | string) : undefined;
    const sendError: ProviderSendError = {
      provider: 'twilio',
      ...(status !== undefined ? { status } : {}),
      ...(code !== undefined ? { code } : {}),
      ...(typeof e.message === 'string' ? { message: e.message } : {}),
      ...(typeof e.moreInfo === 'string' ? { moreInfo: e.moreInfo } : {}),
    };
    // `status` is also hoisted onto the Error so the handler's HTTP-based retry decision is unchanged.
    return Object.assign(new Error(`Twilio send failed${status !== undefined ? ` (${status})` : ''}`), {
      ...(status !== undefined ? { status } : {}),
      sendError,
    });
  }
}
