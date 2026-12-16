import type { InboundEvent } from '../provider.types.js';
import { parseTwilioWhatsApp, type TwilioParams } from './parse.js';
import { verifyTwilioSignature } from './signature.js';

export interface TwilioWhatsAppOptions {
  /** Twilio account Auth Token (secret) used for X-Twilio-Signature validation. */
  authToken: string;
  defaultBrand: string;
}

/**
 * Twilio-hosted WhatsApp transport. Separate from the Meta Cloud provider: it validates Twilio's
 * X-Twilio-Signature and normalizes Twilio's form-encoded inbound into the same internal
 * InboundEvent the Meta pipeline already consumes. It does not send outbound messages (Meta remains
 * the outbound provider).
 */
export class TwilioWhatsAppProvider {
  readonly name = 'twilio_whatsapp' as const;

  constructor(private readonly opts: TwilioWhatsAppOptions) {}

  /** @param url exact external request URL (from trusted config, incl. any query string). */
  verifySignature(url: string, signature: string | undefined, params: TwilioParams): boolean {
    return verifyTwilioSignature(this.opts.authToken, signature, url, params);
  }

  parseInbound(params: TwilioParams): InboundEvent | null {
    return parseTwilioWhatsApp(params, this.opts.defaultBrand);
  }
}
