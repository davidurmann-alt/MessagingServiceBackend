import { describe, it, expect } from 'vitest';
import { parseTwilioWhatsApp } from '../../../../src/providers/whatsapp-twilio/parse.js';

const base = {
  MessageSid: 'SM123',
  From: 'whatsapp:+916291764011',
  To: 'whatsapp:+17853775983',
  WaId: '916291764011',
  NumMedia: '0',
};

describe('parseTwilioWhatsApp', () => {
  it('normalizes a text message to an InboundEvent (WaId is the sender id, bare digits)', () => {
    const ev = parseTwilioWhatsApp({ ...base, Body: 'hello there', ProfileName: 'Alice' }, 'Himalayan Wonders');
    expect(ev).not.toBeNull();
    expect(ev!.kind).toBe('message');
    const m = (ev as unknown as { message: Record<string, unknown> }).message;
    expect(m.provider).toBe('whatsapp');
    expect(m.providerMessageId).toBe('SM123');
    expect(m.from).toBe('916291764011');
    expect(m.brand).toBe('Himalayan Wonders');
    expect(m.text).toBe('hello there');
    expect(m.profileName).toBe('Alice');
    expect(m.media).toBeUndefined();
    expect(typeof m.timestamp).toBe('string');
    expect(m.raw).toBeTruthy();
  });

  it('derives the sender from From ("whatsapp:+<digits>") when WaId is absent', () => {
    const { WaId, ...noWaId } = base;
    void WaId;
    const ev = parseTwilioWhatsApp({ ...noWaId, From: 'whatsapp:+14155551234', Body: 'hi' }, 'brand');
    const m = (ev as unknown as { message: { from: string } }).message;
    expect(m.from).toBe('14155551234');
  });

  it('normalizes a media message: caption goes on media, text is undefined (Meta parity)', () => {
    const ev = parseTwilioWhatsApp(
      {
        ...base,
        Body: 'see photo',
        NumMedia: '1',
        MediaContentType0: 'image/jpeg',
        MediaUrl0: 'https://api.twilio.com/media/ME123',
      },
      'brand',
    );
    const m = (ev as unknown as { message: { text?: string; media?: Record<string, unknown> } }).message;
    expect(m.text).toBeUndefined();
    expect(m.media).toEqual({
      type: 'image',
      url: 'https://api.twilio.com/media/ME123',
      mimeType: 'image/jpeg',
      caption: 'see photo',
    });
  });

  it('maps non image/video/audio MIME types to the "document" category', () => {
    const ev = parseTwilioWhatsApp(
      { ...base, NumMedia: '1', MediaContentType0: 'application/pdf', MediaUrl0: 'https://x/y' },
      'brand',
    );
    const m = (ev as unknown as { message: { media?: { type: string } } }).message;
    expect(m.media!.type).toBe('document');
  });

  it('returns null when MessageSid is missing (unprocessable)', () => {
    const { MessageSid, ...noSid } = base;
    void MessageSid;
    expect(parseTwilioWhatsApp({ ...noSid, Body: 'hi' }, 'brand')).toBeNull();
  });

  it('returns null when there is no sender id', () => {
    expect(parseTwilioWhatsApp({ MessageSid: 'SM1', NumMedia: '0', Body: 'hi' }, 'brand')).toBeNull();
  });
});
