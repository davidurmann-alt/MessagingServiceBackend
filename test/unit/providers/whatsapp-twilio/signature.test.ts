import { describe, it, expect } from 'vitest';
import twilio from 'twilio';
import { verifyTwilioSignature } from '../../../../src/providers/whatsapp-twilio/signature.js';

const TOKEN = 'test-auth-token';
const URL = 'https://public.example.com/webhooks/twilio/whatsapp';
const PARAMS = {
  MessageSid: 'SM123',
  From: 'whatsapp:+916291764011',
  To: 'whatsapp:+17853775983',
  Body: 'hello',
  NumMedia: '0',
};

const validSig = () => twilio.getExpectedTwilioSignature(TOKEN, URL, PARAMS);

describe('verifyTwilioSignature', () => {
  it('accepts a valid signature over the exact URL + params', () => {
    expect(verifyTwilioSignature(TOKEN, validSig(), URL, PARAMS)).toBe(true);
  });

  it('rejects an invalid signature', () => {
    expect(verifyTwilioSignature(TOKEN, 'bogus-signature', URL, PARAMS)).toBe(false);
  });

  it('rejects a missing signature header (fail closed)', () => {
    expect(verifyTwilioSignature(TOKEN, undefined, URL, PARAMS)).toBe(false);
    expect(verifyTwilioSignature(TOKEN, '', URL, PARAMS)).toBe(false);
  });

  it('fails closed when the auth token is missing', () => {
    expect(verifyTwilioSignature('', validSig(), URL, PARAMS)).toBe(false);
  });

  it('rejects when the URL differs (e.g. computed from an untrusted host header)', () => {
    const wrongUrl = 'https://internal.local/webhooks/twilio/whatsapp';
    expect(verifyTwilioSignature(TOKEN, validSig(), wrongUrl, PARAMS)).toBe(false);
  });

  it('rejects when a param is tampered after signing', () => {
    expect(verifyTwilioSignature(TOKEN, validSig(), URL, { ...PARAMS, Body: 'tampered' })).toBe(false);
  });
});
