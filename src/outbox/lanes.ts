import type { OutboxType } from '../db/schema.js';

/**
 * Job types that move messages between guest and agent and never call Guided Boost. They run in
 * their own lane so a slow or down Guided Boost can never delay a guest message reaching an agent,
 * or an agent's (already claimed) reply reaching the guest.
 */
export const DELIVERY_TYPES: readonly OutboxType[] = [
  'process_inbound_whatsapp',
  'handle_whatsapp_status',
  'relay_to_telegram',
  'telegram_enrich',
  'telegram_notify',
  'unanswered_check',
  'wa_send_outbound',
];

/** Delivery lane: exactly the types above. */
export const DELIVERY_LANE = { name: 'delivery', include: DELIVERY_TYPES } as const;

/**
 * Guided Boost lane: every OTHER type (gb_*). Defined as "not delivery" rather than a list so a new
 * job type can never be orphaned with no lane to run it.
 */
export const GB_LANE = { name: 'guided_boost', exclude: DELIVERY_TYPES } as const;
