import { describe, it, expect } from 'vitest';
import { redactEmails, scrubPiiForDisplay } from '../../../src/logging/sanitize.js';

describe('R4: email redaction for operator displays', () => {
  it('redacts the personal part of an address, keeping the (diagnostic) domain', () => {
    expect(redactEmails('owner is maya.lind+trek@example.org now')).toBe('owner is [email]@example.org now');
  });
  it('redacts every address in a string', () => {
    expect(redactEmails('a@x.org and b.c@sub.y.co.uk')).toBe('[email]@x.org and [email]@sub.y.co.uk');
  });
  it('leaves Telegram @handles and non-address text alone', () => {
    expect(redactEmails('blocked by @maya_bot; see /api/messaging/claim')).toBe('blocked by @maya_bot; see /api/messaging/claim');
  });
  it('display scrub handles phones and emails together in one string', () => {
    const out = scrubPiiForDisplay('GB 400 for maya@example.org (+91 62917 64011): code 131026');
    expect(out).toBe('GB 400 for [email]@example.org ([redacted]): code 131026'); // short codes kept
  });
  it('emails are scrubbed BEFORE phones: digits inside an address cannot leak the rest of it', () => {
    const out = scrubPiiForDisplay('link failed for maya1234567@example.org');
    expect(out).toBe('link failed for [email]@example.org');
    expect(out).not.toContain('maya');
  });
  it('keeps the diagnostic structure (status codes, job types, provider codes)', () => {
    const out = scrubPiiForDisplay('Telegram sendMessage failed: 403 Forbidden: bot was blocked by the user');
    expect(out).toBe('Telegram sendMessage failed: 403 Forbidden: bot was blocked by the user');
  });
});
import { scrubPii, redactPhoneNumbers, sanitizeAlertText } from '../../../src/logging/sanitize.js';

describe('redactPhoneNumbers', () => {
  const PHONES = [
    '916291764011',
    '+91 62917 64011',
    '+91-62917-64011',
    '(91) 62917 64011',
    '+91.62917.64011',
  ];
  for (const phone of PHONES) {
    it(`redacts "${phone}" (digits never survive)`, () => {
      const out = redactPhoneNumbers(`recipient ${phone} not allowed`);
      expect(out).toContain('[redacted]');
      expect(out).not.toContain('62917');
      expect(out).not.toContain('64011');
      expect(out).not.toContain('916291764011');
    });
  }

  it('does not redact ordinary short numbers (<=6 digits, e.g. a Meta error code)', () => {
    expect(redactPhoneNumbers('error code 131030 subtype 42 http 404')).toBe(
      'error code 131030 subtype 42 http 404',
    );
  });

  it('leaves non-numeric text intact', () => {
    expect(redactPhoneNumbers('Recipient phone number not in allowed list')).toBe(
      'Recipient phone number not in allowed list',
    );
  });
});

describe('scrubPii', () => {
  it('strips URLs and token-shaped strings before redacting phones', () => {
    const t = scrubPii('see https://x.y/z tok 123456:ABCDEFGHIJKLMNOPQRSTUV call +91 62917 64011');
    expect(t).toContain('[url]');
    expect(t).toContain('[token]');
    expect(t).toContain('[redacted]');
    expect(t).not.toContain('62917');
  });

  it('preserves a 6-digit Meta error code embedded in the message', () => {
    expect(scrubPii('(#131030) Recipient phone number not in allowed list')).toContain('#131030');
  });
});

describe('sanitizeAlertText', () => {
  it('caps length at 500 and still scrubs PII', () => {
    const t = sanitizeAlertText('n +91 62917 64011 ' + 'x'.repeat(2000));
    expect(t.length).toBeLessThanOrEqual(500);
    expect(t).toContain('[redacted]');
    expect(t).not.toContain('62917');
  });

  it('preserves the existing URL/token sanitization', () => {
    const t = sanitizeAlertText('fetch https://api.telegram.org/bot123456:ABCDEFGHIJKLMNOPQRSTUVWX/x failed');
    expect(t).not.toContain('https://');
    expect(t).not.toContain('ABCDEFGHIJKLMNOPQRSTUVWX');
    expect(t).toContain('[url]');
  });
});
