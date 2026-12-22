// Shared, PII-aware sanitization for anything derived from provider errors that may reach a log
// sink, a persisted failure reason, or an external alert channel (e.g. the dead-letter Telegram
// alert). Centralised so every path scrubs consistently.

const ALERT_MAX = 500;

/**
 * Redact phone-number-like sequences. Matches a run of 7+ digits that may be written with a
 * leading `+` and separated by spaces, hyphens, dots or parentheses — e.g. `916291764011`,
 * `+91 62917 64011`, `+91-62917-64011`, `(91) 62917 64011`. Ordinary short numbers (≤6 digits,
 * such as a Meta error code like 131030) are left intact.
 */
export function redactPhoneNumbers(text: string): string {
  return text.replace(/\+?\d(?:[\s().\-]*\d){6,}/g, '[redacted]');
}

/** Strip URLs and token-shaped strings (provider errors can embed them). */
function stripUrlsAndTokens(text: string): string {
  return text
    .replace(/https?:\/\/\S+/gi, '[url]')
    .replace(/\d{5,}:[A-Za-z0-9_-]{20,}/g, '[token]') // e.g. a Telegram bot token
    .replace(/Bearer\s+\S+/gi, 'Bearer [token]');
}

/**
 * Scrub free text for logs / persisted fields: strip URLs and token-shaped strings FIRST (so a
 * token's digits aren't partially rewritten), then redact phone-like PII. No length cap.
 */
export function scrubPii(text: string): string {
  return redactPhoneNumbers(stripUrlsAndTokens(text));
}

/**
 * Redact the personal part of email addresses, keeping the domain: `maya.l+x@example.org` ->
 * `[email]@example.org`. The domain stays because it is diagnostic (a staff vs a guest address) and a
 * free-mail domain identifies nobody. Telegram-style `@handles` (no local part) are not touched.
 */
export function redactEmails(text: string): string {
  return text.replace(/[A-Za-z0-9._%+-]+@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})/g, '[email]@$1');
}

/**
 * Scrub for operator-facing displays (e.g. GET /admin/outbox): URLs and tokens, then emails, then
 * phones. Emails go BEFORE phones: otherwise a digit run inside an address (`maya1234567@x.org`) is
 * rewritten first, the email no longer matches, and the rest of the local part leaks.
 */
export function scrubPiiForDisplay(text: string): string {
  return redactPhoneNumbers(redactEmails(stripUrlsAndTokens(text)));
}

/** Scrub for an external alert channel: scrubPii plus a hard length cap. */
export function sanitizeAlertText(text: string): string {
  const clean = scrubPii(text);
  return clean.length > ALERT_MAX ? clean.slice(0, ALERT_MAX - 1) + '…' : clean;
}
