import { and, eq } from 'drizzle-orm';
import type { Db } from './client.js';
import { telegramRelays } from './schema.js';

export type TelegramRelay = typeof telegramRelays.$inferSelect;

export interface NewRelay {
  telegramChatId: string;
  telegramMessageId: string;
  conversationId: string;
  sourceMessageId?: string | null;
  kind: 'relay' | 'pending_confirm' | 'pending_release';
  draftText?: string | null;
}

export class TelegramRelaysRepo {
  constructor(private readonly db: Db) {}

  async insert(r: NewRelay): Promise<void> {
    await this.db
      .insert(telegramRelays)
      .values({ ...r, sourceMessageId: r.sourceMessageId ?? null, draftText: r.draftText ?? null })
      .onConflictDoNothing();
  }

  /** Distinct chats that hold a card (kind 'relay') for this conversation — who to tell when it is claimed. */
  async chatsWithCard(conversationId: string): Promise<string[]> {
    const rows = await this.db
      .selectDistinct({ chatId: telegramRelays.telegramChatId })
      .from(telegramRelays)
      .where(and(eq(telegramRelays.conversationId, conversationId), eq(telegramRelays.kind, 'relay')));
    return rows.map((r) => r.chatId);
  }

  async findBySource(sourceMessageId: string, kind = 'relay'): Promise<TelegramRelay | undefined> {
    const [row] = await this.db
      .select()
      .from(telegramRelays)
      .where(and(eq(telegramRelays.sourceMessageId, sourceMessageId), eq(telegramRelays.kind, kind)));
    return row;
  }

  /** All relay rows for a source message (one per recipient chat when fanning out). */
  async findAllBySource(sourceMessageId: string, kind = 'relay'): Promise<TelegramRelay[]> {
    return this.db
      .select()
      .from(telegramRelays)
      .where(and(eq(telegramRelays.sourceMessageId, sourceMessageId), eq(telegramRelays.kind, kind)));
  }

  /** Relay row for a specific source message AND recipient chat — per-recipient idempotency guard. */
  async findBySourceAndChat(
    sourceMessageId: string,
    telegramChatId: string,
    kind = 'relay',
  ): Promise<TelegramRelay | undefined> {
    const [row] = await this.db
      .select()
      .from(telegramRelays)
      .where(
        and(
          eq(telegramRelays.sourceMessageId, sourceMessageId),
          eq(telegramRelays.telegramChatId, telegramChatId),
          eq(telegramRelays.kind, kind),
        ),
      );
    return row;
  }

  async findByTelegramMessage(
    telegramChatId: string,
    telegramMessageId: string,
  ): Promise<TelegramRelay | undefined> {
    const [row] = await this.db
      .select()
      .from(telegramRelays)
      .where(
        and(
          eq(telegramRelays.telegramChatId, telegramChatId),
          eq(telegramRelays.telegramMessageId, telegramMessageId),
        ),
      );
    return row;
  }

  async insertPendingConfirm(r: {
    telegramChatId: string;
    telegramMessageId: string;
    conversationId: string;
    draftText: string;
  }): Promise<void> {
    await this.insert({ ...r, kind: 'pending_confirm' });
  }

  /**
   * A pending release prompt. `draftText` holds a JSON blob { note, agents } so the agent's answer to
   * the GB "whose guest is this?" question can be mapped back to the note and the colleague candidates.
   */
  async insertPendingRelease(r: {
    telegramChatId: string;
    telegramMessageId: string;
    conversationId: string;
    note: string;
    agents: { agentEmail: string; name: string }[];
  }): Promise<void> {
    await this.insert({
      telegramChatId: r.telegramChatId,
      telegramMessageId: r.telegramMessageId,
      conversationId: r.conversationId,
      kind: 'pending_release',
      draftText: JSON.stringify({ note: r.note, agents: r.agents }),
    });
  }
}
