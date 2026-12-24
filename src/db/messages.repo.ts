import { and, eq, sql, type SQL } from 'drizzle-orm';
import type { Db } from './client.js';
import { messages } from './schema.js';
import type { MediaRef } from '../providers/provider.types.js';

export type MessageRow = typeof messages.$inferSelect;

export interface NewInbound {
  providerMessageId: string;
  text?: string | null;
  media?: MediaRef | null;
  status: string;
}

const rankOf = (expr: SQL) =>
  sql`(case ${expr} when 'sent' then 1 when 'delivered' then 2 when 'read' then 3 when 'failed' then 4 else 0 end)`;

export class MessagesRepo {
  constructor(private readonly db: Db) {}

  /** Retry-safe: returns the existing row when this provider message was already stored. */
  async insertInboundIfNew(conversationId: string, m: NewInbound): Promise<MessageRow> {
    const [existing] = await this.db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.provider, 'whatsapp'),
          eq(messages.direction, 'inbound'),
          eq(messages.providerMessageId, m.providerMessageId),
        ),
      );
    if (existing) return existing;
    const [row] = await this.db
      .insert(messages)
      .values({
        conversationId,
        direction: 'inbound',
        provider: 'whatsapp',
        providerMessageId: m.providerMessageId,
        text: m.text ?? null,
        media: m.media ?? null,
        status: m.status,
      })
      .returning();
    return row!;
  }

  /** Idempotent on outbound_key: returns the existing row when this outbound was already created. */
  async insertOutboundIfNew(m: {
    conversationId: string;
    outboundKey: string;
    text: string;
    status: string;
  }): Promise<MessageRow> {
    const [row] = await this.db
      .insert(messages)
      .values({
        conversationId: m.conversationId,
        direction: 'outbound',
        provider: 'whatsapp',
        text: m.text,
        status: m.status,
        outboundKey: m.outboundKey,
      })
      .onConflictDoNothing({ target: messages.outboundKey })
      .returning();
    if (row) return row;
    const [existing] = await this.db.select().from(messages).where(eq(messages.outboundKey, m.outboundKey));
    return existing!;
  }

  async updateOutbound(
    id: string,
    patch: { status: string; providerMessageId?: string; failureReason?: string },
    exec: Db = this.db,
  ): Promise<void> {
    await exec
      .update(messages)
      .set({
        status: patch.status,
        ...(patch.providerMessageId ? { providerMessageId: patch.providerMessageId } : {}),
        ...(patch.failureReason ? { failureReason: patch.failureReason } : {}),
        statusUpdatedAt: new Date(),
      })
      .where(eq(messages.id, id));
  }

  /**
   * When an agent last replied to this guest: the newest outbound message that actually went out
   * (anything but 'failed'), or null. Used to decide whether a guest's message is still unanswered.
   */
  async latestAgentReplyAt(conversationId: string): Promise<Date | null> {
    const [row] = await this.db
      .select({ at: sql<Date | string | null>`max(${messages.createdAt})` })
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, conversationId),
          eq(messages.direction, 'outbound'),
          sql`${messages.status} <> 'failed'`,
        ),
      );
    return row?.at ? new Date(row.at) : null;
  }

  async getById(id: string): Promise<MessageRow | undefined> {
    const [row] = await this.db.select().from(messages).where(eq(messages.id, id));
    return row;
  }

  async setGbMessageId(id: string, gbMessageId: string): Promise<void> {
    await this.db.update(messages).set({ gbMessageId }).where(eq(messages.id, id));
  }

  /** Updates the outbound message carrying this provider id. Returns the row, or undefined when none matched
   *  or the update would regress the status (late delivered after read) / overwrite failed. */
  async updateStatusByProviderId(
    providerMessageId: string,
    status: string,
    now: Date = new Date(),
  ): Promise<MessageRow | undefined> {
    const [row] = await this.db
      .update(messages)
      .set({ status, statusUpdatedAt: now })
      .where(
        and(
          // Out-of-order guard: only move forward (sent < delivered < read); 'failed' is terminal.
          sql`${messages.status} <> 'failed'`,
          sql`${rankOf(sql`${status}::text`)} > ${rankOf(sql`${messages.status}`)}`,
          eq(messages.provider, 'whatsapp'),
          eq(messages.direction, 'outbound'),
          eq(messages.providerMessageId, providerMessageId),
        ),
      )
      .returning();
    return row;
  }
}
