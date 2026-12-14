import { desc, eq, isNotNull } from 'drizzle-orm';
import type { Db } from './client.js';
import { conversations } from './schema.js';
import { normalizePhone, personKey } from '../domain/person.js';

export type Conversation = typeof conversations.$inferSelect;

export class ConversationsRepo {
  constructor(private readonly db: Db) {}

  async upsertByPerson(brand: string, phone: string, lastInboundAt: Date): Promise<Conversation> {
    const waPhone = normalizePhone(phone);
    const [row] = await this.db
      .insert(conversations)
      .values({ brand, waPhone, personKey: personKey(brand, phone), lastInboundAt })
      .onConflictDoUpdate({
        target: [conversations.brand, conversations.personKey],
        set: { waPhone, lastInboundAt, updatedAt: new Date() },
      })
      .returning();
    return row!;
  }

  async getById(id: string): Promise<Conversation | undefined> {
    const [row] = await this.db.select().from(conversations).where(eq(conversations.id, id));
    return row;
  }

  /** Read-only list for the admin API, most-recent activity first. */
  async listRecent(limit = 50): Promise<Conversation[]> {
    return this.db
      .select()
      .from(conversations)
      .orderBy(desc(conversations.lastInboundAt))
      .limit(Math.min(Math.max(limit, 1), 200));
  }

  async mostRecentByLastInbound(): Promise<Conversation | null> {
    const [row] = await this.db
      .select()
      .from(conversations)
      .where(isNotNull(conversations.lastInboundAt))
      .orderBy(desc(conversations.lastInboundAt))
      .limit(1);
    return row ?? null;
  }

  async setGbRefs(
    id: string,
    refs: { gbPersonId: string; gbConversationId: string; latestGbLeadId: string },
  ): Promise<void> {
    await this.db
      .update(conversations)
      .set({ ...refs, updatedAt: new Date() })
      .where(eq(conversations.id, id));
  }
}
