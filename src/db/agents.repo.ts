import { eq, inArray, notInArray, and, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { Db } from './client.js';
import { agents } from './schema.js';

export type Agent = typeof agents.$inferSelect;

/** One agent as projected from the Guided Boost roster. */
export interface GbAgentUpsert {
  agentEmail: string;
  displayName?: string | null;
  telegramChatId?: string | null;
  brands?: string[] | null;
  active: boolean;
}

/**
 * Registry of Telegram agents, keyed on the stable `agent_email`.
 *
 * Identity rules enforced here:
 * - Upserts are keyed on `agent_email` (never on a Telegram display name).
 * - `telegram_chat_id` is UNIQUE. On a collision (the incoming chat id already belongs to a DIFFERENT
 *   agent), we DO NOT transfer the mapping automatically: we keep the existing holder's mapping, leave
 *   the colliding agent's chat id unchanged, and log the conflict for manual resolution.
 */
export class AgentsRepo {
  constructor(private readonly db: Db, private readonly logger?: Logger) {}

  async findByEmail(agentEmail: string): Promise<Agent | undefined> {
    const [row] = await this.db.select().from(agents).where(eq(agents.agentEmail, agentEmail));
    return row;
  }

  /** Returns the agent mapped to this Telegram chat id, or undefined. Caller checks `.active`. */
  async findByChatId(telegramChatId: string): Promise<Agent | undefined> {
    const [row] = await this.db
      .select()
      .from(agents)
      .where(eq(agents.telegramChatId, String(telegramChatId)));
    return row;
  }

  async list(): Promise<Agent[]> {
    return this.db.select().from(agents).orderBy(agents.agentEmail);
  }

  /**
   * Resolve agent emails to their ACTIVE Telegram chat ids, preserving the input order and dropping
   * emails with no active chat mapping. Used to route a guest card to routing.recipients' private chats.
   */
  async findActiveChatIdsByEmails(emails: string[]): Promise<string[]> {
    const wanted = emails.filter((e) => e);
    if (wanted.length === 0) return [];
    const rows = await this.db
      .select({ agentEmail: agents.agentEmail, chatId: agents.telegramChatId, active: agents.active })
      .from(agents)
      .where(inArray(agents.agentEmail, wanted));
    const chatByEmail = new Map<string, string>();
    for (const r of rows) {
      if (r.active && r.chatId) chatByEmail.set(r.agentEmail, r.chatId);
    }
    const out: string[] = [];
    const seen = new Set<string>();
    for (const email of wanted) {
      const chat = chatByEmail.get(email);
      if (chat && !seen.has(chat)) {
        seen.add(chat);
        out.push(chat);
      }
    }
    return out;
  }

  /**
   * Upsert one agent from the GB roster, keyed on agent_email.
   *
   * chat-id collision policy (no auto-transfer): if `telegramChatId` is already held by a different
   * agent, the chat id is NOT applied — the existing mapping is preserved and the conflict is logged.
   * Returns false when the chat id was withheld due to a collision, true otherwise.
   */
  async upsertFromGb(a: GbAgentUpsert): Promise<{ upserted: true; chatIdApplied: boolean }> {
    const incomingChat = a.telegramChatId ? String(a.telegramChatId) : null;
    // chatIdApplied is false ONLY on a genuine collision (chat held by a different agent).
    let chatIdApplied = true;
    let applyChat: string | null = null; // the chat id to write, or null = leave existing untouched

    if (incomingChat) {
      const holder = await this.findByChatId(incomingChat);
      if (holder && holder.agentEmail !== a.agentEmail) {
        chatIdApplied = false; // collision: preserve the existing holder's mapping, do not transfer
        this.logger?.warn(
          { event: 'agent_chat_id_conflict', agentEmail: a.agentEmail, heldBy: holder.agentEmail },
          'telegram chat id already mapped to another agent; preserving existing mapping (manual resolution required)',
        );
      } else {
        applyChat = incomingChat;
      }
    }

    const existing = await this.findByEmail(a.agentEmail);
    const brands = a.brands ?? null;

    if (!existing) {
      await this.db.insert(agents).values({
        agentEmail: a.agentEmail,
        displayName: a.displayName ?? null,
        // Never steal another agent's chat id: a withheld chat is stored as null on insert.
        telegramChatId: applyChat,
        brands,
        active: a.active,
        source: 'gb',
        lastSyncedAt: new Date(),
      });
      return { upserted: true, chatIdApplied };
    }

    const set: Partial<typeof agents.$inferInsert> = {
      displayName: a.displayName ?? null,
      brands,
      active: a.active,
      source: 'gb',
      lastSyncedAt: new Date(),
      updatedAt: new Date(),
    };
    // Only move the chat mapping when a non-colliding chat id was provided. A GB response that omits
    // the chat id (or collides) never clears an existing working mapping.
    if (applyChat !== null) set.telegramChatId = applyChat;
    await this.db.update(agents).set(set).where(eq(agents.agentEmail, a.agentEmail));
    return { upserted: true, chatIdApplied };
  }

  /**
   * Deactivate GB-sourced agents whose email is NOT in `seenEmails`. MUST be called only after a
   * complete, successful roster pull — a failed/partial sync must never reach this. config-sourced
   * agents (e.g. David's backfill) are never deactivated here.
   */
  async deactivateGbAgentsNotIn(seenEmails: string[]): Promise<number> {
    const base = and(eq(agents.source, 'gb'), eq(agents.active, true));
    const where = seenEmails.length
      ? and(base, notInArray(agents.agentEmail, seenEmails))
      : base;
    const rows = await this.db
      .update(agents)
      .set({ active: false, updatedAt: new Date() })
      .where(where)
      .returning({ id: agents.id });
    return rows.length;
  }

  /**
   * Ensure a configured agent exists (David backfill). Idempotent and non-destructive:
   * - creates the row if absent (source='config', active=true);
   * - sets the chat id only when it's free (never steals another agent's chat id);
   * - sets is_admin when requested; never clears flags it didn't set.
   *
   * active-state semantics for an EXISTING row:
   * - `reactivate: true`  -> reclaim the configured identity: force active=true AND re-stamp
   *   source='config'. Used when the agent is ABSENT from a successfully fetched GB roster, so the
   *   primary agent stays recoverable and a later reconcile (which only touches source='gb') leaves
   *   him alone.
   * - `reactivate` falsy -> leave `active` and `source` untouched. This is what preserves an explicit
   *   GB `enabled:false`: when the sync already wrote active=false for a disabled agent, the backfill
   *   must not force him back on.
   */
  async ensureConfiguredAgent(a: {
    agentEmail: string;
    telegramChatId?: string | null;
    isAdmin?: boolean;
    reactivate?: boolean;
  }): Promise<void> {
    const chat = a.telegramChatId ? String(a.telegramChatId) : null;
    const existing = await this.findByEmail(a.agentEmail);

    // Determine whether the chat id is free to assign to this agent.
    let chatIsFree = false;
    if (chat) {
      const holder = await this.findByChatId(chat);
      chatIsFree = !holder || holder.agentEmail === a.agentEmail;
      if (!chatIsFree) {
        this.logger?.warn(
          { event: 'agent_chat_id_conflict', agentEmail: a.agentEmail, heldBy: holder!.agentEmail },
          'configured agent chat id already mapped to another agent; preserving existing mapping',
        );
      }
    }

    if (!existing) {
      await this.db.insert(agents).values({
        agentEmail: a.agentEmail,
        telegramChatId: chat && chatIsFree ? chat : null,
        active: true,
        isAdmin: a.isAdmin ?? false,
        source: 'config',
        lastSyncedAt: new Date(),
      });
      return;
    }

    const set: Partial<typeof agents.$inferInsert> = { updatedAt: new Date() };
    if (a.isAdmin) set.isAdmin = true;
    // Reclaim the configured identity only when asked (agent absent from a successful roster). This
    // avoids overriding an explicit GB enabled:false, and re-stamping source='config' keeps the
    // primary agent out of future gb-roster reconciliation.
    if (a.reactivate) {
      set.active = true;
      set.source = 'config';
    }
    if (chat && chatIsFree && existing.telegramChatId !== chat) set.telegramChatId = chat;
    await this.db.update(agents).set(set).where(eq(agents.agentEmail, a.agentEmail));
  }

  /**
   * Make the registry's admins EXACTLY `adminEmails` (grant listed, revoke everyone else).
   *
   * Revocation is opt-in per call (`revokeOthers`): the caller passes it only when the configured
   * set is authoritative — i.e. the primary admin's email is known. If it isn't (GB unreachable at
   * boot and no GUIDED_BOOST_AGENT_EMAIL), revoking could strip the primary admin, so only grants are
   * applied. An empty list never revokes anything.
   */
  async reconcileAdmins(adminEmails: string[], opts: { revokeOthers: boolean }): Promise<{ revoked: string[] }> {
    // Case-insensitive: config is typed by people ("Sue@HW.test") while the registry holds GB's
    // canonical lowercase address. An exact match here would REVOKE the real admin over a capital letter.
    const wanted = [...new Set(adminEmails.map((e) => e.trim().toLowerCase()).filter((e) => e))];
    if (wanted.length === 0) return { revoked: [] };
    const lowerEmail = sql`lower(${agents.agentEmail})`;
    const list = sql.join(wanted.map((e) => sql`${e}`), sql`, `);
    await this.db.update(agents).set({ isAdmin: true, updatedAt: new Date() }).where(sql`${lowerEmail} in (${list})`);
    if (!opts.revokeOthers) return { revoked: [] };
    const rows = await this.db
      .update(agents)
      .set({ isAdmin: false, updatedAt: new Date() })
      .where(and(eq(agents.isAdmin, true), sql`${lowerEmail} not in (${list})`))
      .returning({ agentEmail: agents.agentEmail });
    const revoked = rows.map((r) => r.agentEmail);
    if (revoked.length) {
      this.logger?.warn({ event: 'admin_revoked', revoked }, 'admin rights revoked (no longer in the configured admin set)');
    }
    return { revoked };
  }

  /** Mark specific emails as admins (idempotent). */
  async setAdmins(emails: string[]): Promise<void> {
    if (emails.length === 0) return;
    await this.db
      .update(agents)
      .set({ isAdmin: true, updatedAt: new Date() })
      .where(inArray(agents.agentEmail, emails));
  }
}
