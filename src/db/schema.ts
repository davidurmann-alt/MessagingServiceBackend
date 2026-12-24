import { sql } from 'drizzle-orm';
import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';

const id = () => uuid('id').primaryKey().default(sql`gen_random_uuid()`);
const ts = (name: string) => timestamp(name, { withTimezone: true });

export type OutboxType =
  | 'process_inbound_whatsapp'
  | 'handle_whatsapp_status'
  | 'relay_to_telegram'
  | 'telegram_enrich'
  | 'gb_identify'
  | 'gb_record_inbound'
  | 'gb_record_outbound'
  | 'gb_update_status'
  | 'gb_relay_log'
  | 'gb_claim'
  | 'gb_release'
  | 'gb_link_email'
  | 'telegram_notify'
  | 'unanswered_check'
  | 'wa_send_outbound';

export type OutboxState = 'pending' | 'in_progress' | 'succeeded' | 'failed' | 'dead';

/**
 * Registered Telegram agents. A projection of the Guided Boost roster (GET /api/messaging/agents),
 * keyed on the stable `agent_email`. GB remains the source of truth for the roster; this table adds
 * MSB-local operational flags (is_admin, active override) and the Telegram DM chat mapping used for
 * identity. Phase M0: registry + attribution only — no conversation assignment/ownership here yet.
 */
export const agents = pgTable('agents', {
  id: id(),
  // Stable identity from Guided Boost. Never derived from a Telegram display name.
  agentEmail: text('agent_email').notNull().unique(),
  // Human-readable label from GB (not used for authentication).
  displayName: text('display_name'),
  // The agent's Telegram DM chat id (identity for auth/attribution). Nullable; unique when present.
  telegramChatId: text('telegram_chat_id').unique(),
  // Telegram user id (from `message.from.id`); captured for future group-chat support, unused for auth now.
  telegramUserId: text('telegram_user_id'),
  // Brands this agent serves (string[] from GB).
  brands: jsonb('brands'),
  isAdmin: boolean('is_admin').notNull().default(false),
  // Mirrors GB `enabled` (plus local override). Disabled/removed agents are deactivated, never deleted.
  active: boolean('active').notNull().default(true),
  source: text('source').notNull().default('gb'), // gb | config
  lastSyncedAt: ts('last_synced_at'),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const inboundEvents = pgTable('inbound_events', {
  id: id(),
  provider: text('provider').notNull(),
  eventKey: text('event_key').notNull().unique(),
  providerMessageId: text('provider_message_id'),
  kind: text('kind').notNull(), // message | status
  payload: jsonb('payload').notNull(),
  rawPost: jsonb('raw_post'),
  receivedAt: ts('received_at').notNull().defaultNow(),
  state: text('state').notNull().default('received'), // received|processing|processed|failed
  attempts: integer('attempts').notNull().default(0),
  lastError: text('last_error'),
});

export const conversations = pgTable(
  'conversations',
  {
    id: id(),
    brand: text('brand').notNull(),
    waPhone: text('wa_phone').notNull(),
    personKey: text('person_key').notNull(),
    gbPersonId: text('gb_person_id'),
    gbConversationId: text('gb_conversation_id'),
    latestGbLeadId: text('latest_gb_lead_id'),
    lastInboundAt: ts('last_inbound_at'),
    // Owner-based routing (from GB identify). Nullable until the first successful identify.
    // ownerEmail/ownerName: the assigned agent, when any. assignmentState: 'unassigned' | 'assigned'.
    // routingTo: GB's routing.to ('brand_agents' | 'owner' | 'admins'). routingRecipients: [{agentEmail,name}].
    ownerEmail: text('owner_email'),
    ownerName: text('owner_name'),
    assignmentState: text('assignment_state'),
    routingTo: text('routing_to'),
    routingRecipients: jsonb('routing_recipients'),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [unique('conversations_brand_person_key_uq').on(t.brand, t.personKey)],
);

export const messages = pgTable(
  'messages',
  {
    id: id(),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => conversations.id),
    direction: text('direction').notNull(), // inbound | outbound
    provider: text('provider').notNull(),
    providerMessageId: text('provider_message_id'),
    text: text('text'),
    media: jsonb('media'),
    status: text('status').notNull(), // received|sent|delivered|read|failed
    failureReason: text('failure_reason'),
    outboundKey: text('outbound_key').unique(),
    gbMessageId: text('gb_message_id'),
    createdAt: ts('created_at').notNull().defaultNow(),
    statusUpdatedAt: ts('status_updated_at'),
  },
  (t) => [index('messages_provider_message_id_idx').on(t.providerMessageId)],
);

export const telegramRelays = pgTable(
  'telegram_relays',
  {
    id: id(),
    telegramChatId: text('telegram_chat_id').notNull(),
    telegramMessageId: text('telegram_message_id').notNull(),
    conversationId: uuid('conversation_id'),
    sourceMessageId: uuid('source_message_id'),
    kind: text('kind').notNull().default('relay'), // relay | pending_confirm
    draftText: text('draft_text'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [unique('telegram_relays_chat_message_uq').on(t.telegramChatId, t.telegramMessageId)],
);

export const outbox = pgTable(
  'outbox',
  {
    id: id(),
    type: text('type').$type<OutboxType>().notNull(),
    payload: jsonb('payload').notNull(),
    idempotencyKey: text('idempotency_key').unique(),
    state: text('state').$type<OutboxState>().notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: ts('next_attempt_at').notNull().defaultNow(),
    lastError: text('last_error'),
    claimedAt: ts('claimed_at'),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('outbox_state_next_attempt_idx').on(t.state, t.nextAttemptAt)],
);
