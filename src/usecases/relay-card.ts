import { describeMedia } from '../domain/media.js';
import { fitTelegramText, TELEGRAM_SAFE_LIMIT } from '../providers/telegram/errors.js';
import type { MediaRef } from '../providers/provider.types.js';

export interface RelayCardInput {
  conversationId: string;
  phone: string;
  text?: string | null;
  media?: MediaRef | null;
  guestFirstName?: string;
  trip?: string;
  leadOwner?: string;
}

export function formatRelayCard(i: RelayCardInput): string {
  const fullBody = i.media ? [i.text, describeMedia(i.media)].filter(Boolean).join('\n') : (i.text ?? '');
  const head = [`🆕 ${i.guestFirstName || 'Guest'} — ${i.trip || 'pending'}`, `📞 ${i.phone}`, `👤 ${i.leadOwner || 'unassigned'}`, ''];
  const tail = ['', `#conv:${i.conversationId}`];
  // Telegram rejects >4096 chars, which would dead-letter the card and leave the guest unseen. Trim
  // only the guest's text (keeping who/phone/owner and the #conv tag) with an explicit marker. The
  // full text is never lost: it is stored in `messages` and recorded to Guided Boost.
  const fixed = [...head, ...tail].join('\n').length + 1;
  const body = fitTelegramText(fullBody, Math.max(200, TELEGRAM_SAFE_LIMIT - fixed));
  return [...head, body, ...tail].join('\n');
}
