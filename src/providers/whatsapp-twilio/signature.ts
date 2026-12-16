import twilio from 'twilio';
import type { TwilioParams } from './parse.js';

/**
 * Validate an inbound Twilio request using the official SDK (HMAC-SHA1 over the exact external URL
 * plus the sorted POST params). Fails closed: a missing auth token, a missing/empty signature header,
 * or any error during validation returns false. No secret is logged or returned.
 *
 * `url` MUST be the exact externally visible request URL (scheme + host + path + any query string),
 * reconstructed from trusted configuration — not from untrusted forwarded headers.
 */
export function verifyTwilioSignature(
  authToken: string,
  signature: string | undefined,
  url: string,
  params: TwilioParams,
): boolean {
  if (!authToken || typeof signature !== 'string' || signature === '') return false;
  try {
    return twilio.validateRequest(authToken, signature, url, params);
  } catch {
    return false;
  }
}
