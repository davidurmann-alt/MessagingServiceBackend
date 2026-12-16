import type { InboundEvent, MediaRef } from '../provider.types.js';

/** Raw Twilio inbound WhatsApp webhook params (application/x-www-form-urlencoded, flattened). */
export type TwilioParams = Record<string, string>;

/** Map a MIME type to the coarse media category the rest of the system uses (mirrors Meta's `type`). */
function mediaCategory(mime: string | undefined): string {
  if (!mime) return 'media';
  const top = mime.split('/')[0]?.toLowerCase();
  if (top === 'image' || top === 'video' || top === 'audio') return top;
  return 'document';
}

/** Bare-digits sender id, matching Meta's `wa_id` convention (downstream also normalizes). */
function senderId(params: TwilioParams): string {
  // WaId is exactly Meta's wa_id (bare digits) and is the correct sender identifier when present.
  const waId = params.WaId?.trim();
  if (waId) return waId.replace(/\D/g, '');
  // Fallback: derive from From ("whatsapp:+<digits>") by stripping all non-digits.
  return (params.From ?? '').replace(/\D/g, '');
}

/**
 * Normalize a single Twilio inbound WhatsApp message into the internal InboundEvent used by the
 * existing Meta pipeline. Returns null when the payload has no usable message (no MessageSid or no
 * sender) so the caller can persist it as an audit record instead of enqueuing work.
 *
 * Media note: Twilio delivers media as URLs (MediaUrl{n}) that require Basic auth to download. We
 * capture the first media's URL + content type in the normalized event (and the full param set in
 * `raw`); we do NOT download or store the bytes here.
 */
export function parseTwilioWhatsApp(params: TwilioParams, defaultBrand: string): InboundEvent | null {
  const providerMessageId = params.MessageSid?.trim();
  if (!providerMessageId) return null;
  const from = senderId(params);
  if (!from) return null;

  const numMedia = Number.parseInt(params.NumMedia ?? '0', 10);
  const hasMedia = Number.isFinite(numMedia) && numMedia > 0;
  const body = params.Body && params.Body !== '' ? params.Body : undefined;

  let media: MediaRef | undefined;
  if (hasMedia) {
    const mimeType = params.MediaContentType0 || undefined;
    media = {
      type: mediaCategory(mimeType),
      ...(params.MediaUrl0 ? { url: params.MediaUrl0 } : {}),
      ...(mimeType ? { mimeType } : {}),
      // Twilio carries a media caption in Body; mirror Meta where caption lives on the media ref.
      ...(body ? { caption: body } : {}),
    };
  }

  const profileName =
    params.ProfileName && params.ProfileName.trim() !== '' ? params.ProfileName.trim() : undefined;

  return {
    kind: 'message',
    message: {
      provider: 'whatsapp',
      providerMessageId,
      from,
      brand: defaultBrand,
      // For a media message the text sits in media.caption (Meta parity); otherwise Body is the text.
      text: hasMedia ? undefined : body,
      media,
      ...(profileName ? { profileName } : {}),
      // Twilio's inbound webhook has no message timestamp; use receipt time (inbound ≈ send time).
      timestamp: new Date().toISOString(),
      raw: params,
    },
  };
}
