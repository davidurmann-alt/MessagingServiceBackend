import type { MessageStatus } from '../provider.types.js';

/**
 * Map a Twilio message status to the internal delivery-status vocabulary used by the existing
 * status-processing pipeline (handle_whatsapp_status → gb_update_status).
 *
 * Returns null for statuses that carry no delivery signal we track (e.g. `accepted`, `scheduled`,
 * `canceled`, or anything unknown) so the caller can ack-and-drop without enqueuing work.
 *
 * - queued / sending / sent  → 'sent'      (no-op once our row is already 'sent')
 * - delivered                → 'delivered'
 * - read                     → 'read'
 * - failed / undelivered     → 'failed'
 */
export function mapTwilioStatus(raw: string | undefined): MessageStatus | null {
  switch ((raw ?? '').trim().toLowerCase()) {
    case 'queued':
    case 'sending':
    case 'sent':
      return 'sent';
    case 'delivered':
      return 'delivered';
    case 'read':
      return 'read';
    case 'failed':
    case 'undelivered':
      return 'failed';
    default:
      return null;
  }
}
