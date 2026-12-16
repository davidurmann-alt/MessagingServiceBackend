import { describe, it, expect } from 'vitest';
import { mapTwilioStatus } from '../../../../src/providers/whatsapp-twilio/status.js';

describe('mapTwilioStatus', () => {
  it('maps pre-delivery states to "sent"', () => {
    expect(mapTwilioStatus('queued')).toBe('sent');
    expect(mapTwilioStatus('sending')).toBe('sent');
    expect(mapTwilioStatus('sent')).toBe('sent');
  });

  it('maps delivered and read through', () => {
    expect(mapTwilioStatus('delivered')).toBe('delivered');
    expect(mapTwilioStatus('read')).toBe('read');
  });

  it('maps failed and undelivered to "failed"', () => {
    expect(mapTwilioStatus('failed')).toBe('failed');
    expect(mapTwilioStatus('undelivered')).toBe('failed');
  });

  it('is case/whitespace tolerant', () => {
    expect(mapTwilioStatus('  Delivered ')).toBe('delivered');
    expect(mapTwilioStatus('READ')).toBe('read');
  });

  it('returns null for untracked or missing statuses', () => {
    expect(mapTwilioStatus('accepted')).toBeNull();
    expect(mapTwilioStatus('scheduled')).toBeNull();
    expect(mapTwilioStatus('canceled')).toBeNull();
    expect(mapTwilioStatus('')).toBeNull();
    expect(mapTwilioStatus(undefined)).toBeNull();
  });
});
