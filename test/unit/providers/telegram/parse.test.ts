import { describe, expect, it } from 'vitest';
import { parseTelegramUpdate } from '../../../../src/providers/telegram/parse.js';

describe('parseTelegramUpdate', () => {
  it('parses a message', () => {
    expect(parseTelegramUpdate({ update_id: 1, message: { message_id: 5, chat: { id: 42 }, text: 'hi', from: { id: 7, first_name: 'Ann' } } }))
      .toEqual({ chatId: 42, messageId: 5, text: 'hi', fromId: 7, fromFirstName: 'Ann' });
  });
  it('extracts chat.type (private vs group) for the sign-up keyboard decision', () => {
    expect(parseTelegramUpdate({ update_id: 1, message: { message_id: 5, chat: { id: 42, type: 'private' } } })?.chatType).toBe('private');
    expect(parseTelegramUpdate({ update_id: 1, message: { message_id: 5, chat: { id: -9, type: 'group' } } })?.chatType).toBe('group');
    expect(parseTelegramUpdate({ update_id: 1, message: { message_id: 5, chat: { id: 42 } } })).not.toHaveProperty('chatType');
  });
  it('extracts reply_to_message', () => {
    const r = parseTelegramUpdate({ update_id: 1, message: { message_id: 6, chat: { id: 42 }, text: 'x', reply_to_message: { message_id: 3 } } });
    expect(r?.replyToMessageId).toBe(3);
  });
  it('parses an own-contact share (phone + user_id)', () => {
    const r = parseTelegramUpdate({
      update_id: 1,
      message: { message_id: 8, chat: { id: 42 }, from: { id: 7, first_name: 'Ann' },
        contact: { phone_number: '+15551234567', user_id: 7, first_name: 'Ann' } },
    });
    expect(r?.contact).toEqual({ phoneNumber: '+15551234567', userId: 7 });
    expect(r?.fromId).toBe(7);
  });
  it('parses a forwarded contact (phone, no user_id)', () => {
    const r = parseTelegramUpdate({
      update_id: 1,
      message: { message_id: 9, chat: { id: 42 }, from: { id: 7 }, contact: { phone_number: '+1999' } },
    });
    expect(r?.contact).toEqual({ phoneNumber: '+1999' });
    expect(r?.contact?.userId).toBeUndefined();
  });
  it('ignores a contact with no phone_number', () => {
    const r = parseTelegramUpdate({
      update_id: 1,
      message: { message_id: 9, chat: { id: 42 }, from: { id: 7 }, contact: { user_id: 7 } },
    });
    expect(r?.contact).toBeUndefined();
  });
  it('returns null for non-message updates', () => {
    expect(parseTelegramUpdate({ update_id: 1, callback_query: { id: 'a' } })).toBeNull();
    expect(parseTelegramUpdate({ update_id: 1, edited_message: { message_id: 1, chat: { id: 1 } } })).toBeNull();
  });
  it('returns null for garbage', () => {
    for (const g of [null, undefined, 'x', 1, {}, [], { message: 'x' }, { message: { message_id: 'a', chat: { id: 1 } } }, { message: { message_id: 1 } }])
      expect(parseTelegramUpdate(g)).toBeNull();
  });
});
