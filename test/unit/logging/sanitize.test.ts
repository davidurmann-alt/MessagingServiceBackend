import { describe, it, expect } from 'vitest';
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
