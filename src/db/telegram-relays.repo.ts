import { and, eq } from 'drizzle-orm';
import type { Db } from './client.js';
import { telegramRelays } from './schema.js';

export type TelegramRelay = typeof telegramRelays.$inferSelect;

export interface NewRelay {
  telegramChatId: string;
  telegramMessageId: string;
  conversationId: string;
  sourceMessageId?: string | null;
  kind: 'relay' | 'pending_confirm';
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
}
