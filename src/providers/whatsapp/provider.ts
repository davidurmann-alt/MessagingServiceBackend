import type {
  InboundEvent,
  MessagingProvider,
  OutboundMessage,
  SendResult,
} from '../provider.types.js';
import { parseWhatsAppWebhook } from './parse.js';
import { verifyWhatsAppSignature } from './signature.js';

export interface WhatsAppOptions {
  phoneNumberId: string;
  accessToken: string;
  appSecret: string;
  verifyToken: string;
  defaultBrand: string;
  graphApiVersion?: string;
}

/**
 * Structured, secret-free context attached to a failed send so the outbox handler can log Meta's
 * actual Graph API error. Contains NO access token, Authorization header, app/webhook secret, or
 * message body — only the request context plus Meta's own error fields.
 */
export interface MetaGraphError {
  status: number;
  graphApiVersion: string;
  phoneNumberId: string;
  messageType: 'text';
  code?: number;
  message?: string;
  type?: string;
  errorSubcode?: number;
  details?: string;
  fbtraceId?: string;
}

/** Extract Meta Graph API error fields from a response body. Structure only — no redaction here. */
function parseMetaError(body: string): Partial<MetaGraphError> {
  try {
    const err = (JSON.parse(body) as { error?: Record<string, unknown> }).error;
    if (!err || typeof err !== 'object') return {};
    const data = err.error_data as { details?: unknown } | undefined;
    return {
      code: typeof err.code === 'number' ? err.code : undefined,
      message: typeof err.message === 'string' ? err.message : undefined,
      type: typeof err.type === 'string' ? err.type : undefined,
      errorSubcode: typeof err.error_subcode === 'number' ? err.error_subcode : undefined,
      details: typeof data?.details === 'string' ? data.details : undefined,
      fbtraceId: typeof err.fbtrace_id === 'string' ? err.fbtrace_id : undefined,
    };
  } catch {
    return {};
  }
}

export class WhatsAppCloudProvider implements MessagingProvider {
  readonly name = 'whatsapp' as const;
  private readonly graphApiVersion: string;

  constructor(private readonly opts: WhatsAppOptions) {
    this.graphApiVersion = opts.graphApiVersion ?? 'v21.0';
  }

  verifyChallenge(query: Record<string, unknown>): string | null {
    const challenge = query['hub.challenge'];
    if (
      this.opts.verifyToken !== '' &&
      query['hub.mode'] === 'subscribe' &&
      query['hub.verify_token'] === this.opts.verifyToken &&
      typeof challenge === 'string'
    ) {
      return challenge;
    }
    return null;
  }

  verifySignature(rawBody: Buffer, header: string): boolean {
    return verifyWhatsAppSignature(rawBody, header, this.opts.appSecret);
  }

  parseInbound(body: unknown): InboundEvent[] {
    return parseWhatsAppWebhook(body, this.opts.defaultBrand);
  }

  async send(msg: OutboundMessage): Promise<SendResult> {
    const url = `https://graph.facebook.com/${this.graphApiVersion}/${this.opts.phoneNumberId}/messages`;
    const res = await fetch(url, {
      method: 'POST',
      signal: AbortSignal.timeout(10_000), // a hung Graph call must not block the worker; throw -> outbox retries
      headers: {
        Authorization: `Bearer ${this.opts.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: msg.to,
        type: 'text',
        text: { body: msg.text },
      }),
    });
    const text = await res.text();
    if (!res.ok) {
      // Preserve Meta's structured error (code/message/type/subcode/details/fbtrace_id) on the thrown
      // error so the outbox handler can log it. The access token, Authorization header and secrets are
      // never part of a Graph response body, so nothing secret is attached here.
      throw Object.assign(new Error(`WhatsApp send failed: ${res.status} ${text}`), {
        status: res.status,
        waError: {
          status: res.status,
          graphApiVersion: this.graphApiVersion,
          phoneNumberId: this.opts.phoneNumberId,
          messageType: 'text' as const,
          ...parseMetaError(text),
        } satisfies MetaGraphError,
      });
    }
    const id = (JSON.parse(text) as { messages?: { id?: string }[] }).messages?.[0]?.id;
    if (!id) throw new Error(`WhatsApp send: no message id in response: ${text}`);
    return { providerMessageId: id };
  }
}
