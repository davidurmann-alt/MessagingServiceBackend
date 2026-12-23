import type { TelegramInbound } from './types.js';

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

export function parseTelegramUpdate(body: unknown): TelegramInbound | null {
  if (!isObj(body) || !isObj(body.message)) return null;
  const m = body.message;
  if (!isNum(m.message_id) || !isObj(m.chat) || !isNum(m.chat.id)) return null;
  const out: TelegramInbound = { chatId: m.chat.id, messageId: m.message_id };
  if (typeof m.chat.type === 'string') out.chatType = m.chat.type;
  if (typeof m.text === 'string') out.text = m.text;
  if (isObj(m.reply_to_message) && isNum(m.reply_to_message.message_id)) out.replyToMessageId = m.reply_to_message.message_id;
  if (isObj(m.from)) {
    if (isNum(m.from.id)) out.fromId = m.from.id;
    if (typeof m.from.first_name === 'string') out.fromFirstName = m.from.first_name;
  }
  if (isObj(m.contact) && typeof m.contact.phone_number === 'string' && m.contact.phone_number !== '') {
    out.contact = { phoneNumber: m.contact.phone_number };
    // user_id is present only when the sender shared their OWN contact — the vouch we require for sign-up.
    if (isNum(m.contact.user_id)) out.contact.userId = m.contact.user_id;
  }
  return out;
}
