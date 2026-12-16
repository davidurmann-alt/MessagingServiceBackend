import type { Logger } from 'pino';
import type { AgentsRepo } from '../db/agents.repo.js';
import type { GuidedBoostClient, GbAgent } from '../guidedboost/client.js';

export interface SyncAgentsDeps {
  gb: Pick<GuidedBoostClient, 'getAgentMessagingSettings'>;
  agents: AgentsRepo;
  brand?: string;
  logger?: Logger;
}

export interface SyncAgentsResult {
  ok: boolean;
  /** Number of telegram agents upserted from the roster. */
  upserted: number;
  /** Number of previously-active GB agents deactivated by reconciliation. */
  deactivated: number;
  /** Number of chat ids withheld due to a collision (manual resolution needed). */
  conflicts: number;
  /**
   * Emails of the telegram agents present in this (successful) roster pull. Empty on a failed,
   * malformed, or empty roster. Callers use this to tell "absent from the roster" apart from
   * "explicitly disabled by GB" (an absent agent is NOT in this list; a disabled one IS).
   */
  seenEmails: string[];
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Pull the Guided Boost agent roster and project it into the local `agents` registry.
 *
 * Safety guarantees (per approved decisions):
 * - Never throws. A failed or malformed GB response leaves the registry untouched (ok:false), so a
 *   transient GB outage can never wipe or deactivate existing agents.
 * - Reconciliation (deactivating GB agents no longer in the roster) runs ONLY after a complete,
 *   successful pull, and never touches config-sourced agents (e.g. David's backfill).
 * - Telegram chat-id collisions are preserved, not transferred (handled in AgentsRepo.upsertFromGb).
 */
export async function syncAgentsFromGuidedBoost(deps: SyncAgentsDeps): Promise<SyncAgentsResult> {
  const result: SyncAgentsResult = { ok: false, upserted: 0, deactivated: 0, conflicts: 0, seenEmails: [] };

  let roster: GbAgent[];
  try {
    const settings = await deps.gb.getAgentMessagingSettings(deps.brand ? { brand: deps.brand } : undefined);
    if (!settings || !Array.isArray(settings.agents)) {
      // Malformed/empty roster: do nothing. Do NOT reconcile (would deactivate everyone on a bad read).
      deps.logger?.warn({ event: 'agent_sync_skipped' }, 'guided boost returned no agents array; skipping agent sync');
      return result;
    }
    roster = settings.agents;
  } catch (err) {
    deps.logger?.warn(
      { event: 'agent_sync_failed', err: (err as Error).message },
      'agent roster sync from guided boost failed; existing registry left unchanged',
    );
    return result;
  }

  // Only telegram agents are registry-eligible; require a usable email.
  const telegram = roster.filter(
    (a): a is GbAgent => isObj(a) && a.app === 'telegram' && typeof a.agent_email === 'string' && a.agent_email !== '',
  );

  const seen: string[] = [];
  for (const a of telegram) {
    try {
      const res = await deps.agents.upsertFromGb({
        agentEmail: a.agent_email,
        displayName: a.name ?? null,
        telegramChatId: typeof a.chat_id === 'string' && a.chat_id !== '' ? a.chat_id : null,
        brands: Array.isArray(a.brands) ? a.brands.filter((b): b is string => typeof b === 'string') : null,
        active: a.enabled === true,
      });
      result.upserted += 1;
      if (!res.chatIdApplied) result.conflicts += 1;
      seen.push(a.agent_email);
    } catch (err) {
      // A single row failing must not abort the whole sync, but it DOES make the pull incomplete,
      // so we withhold reconciliation below to avoid deactivating agents on partial data.
      deps.logger?.warn(
        { event: 'agent_upsert_failed', agentEmail: a.agent_email, err: (err as Error).message },
        'failed to upsert one agent during sync',
      );
    }
  }

  result.seenEmails = seen;

  if (telegram.length === 0) {
    // A VALID but EMPTY roster (`agents: []`): a successful fetch that lists no telegram agents. We do
    // NOT reconcile here — an empty roster from a transient GB bug or a brand-filter misfire would
    // otherwise deactivate every existing agent. The pull succeeded, so ok:true, but deactivated stays 0.
    deps.logger?.warn(
      { event: 'agent_sync_empty_roster' },
      'guided boost returned an empty agent roster; skipping reconciliation so no existing agent is deactivated',
    );
    result.ok = true;
  } else if (result.upserted === telegram.length) {
    try {
      result.deactivated = await deps.agents.deactivateGbAgentsNotIn(seen);
    } catch (err) {
      deps.logger?.warn(
        { event: 'agent_reconcile_failed', err: (err as Error).message },
        'agent reconciliation failed; no agents deactivated',
      );
    }
    result.ok = true;
  } else {
    deps.logger?.warn(
      { event: 'agent_sync_incomplete', upserted: result.upserted, total: telegram.length },
      'agent sync incomplete; skipping reconciliation so no agent is wrongly deactivated',
    );
  }

  deps.logger?.info(
    { event: 'agent_sync_done', ok: result.ok, upserted: result.upserted, deactivated: result.deactivated, conflicts: result.conflicts },
    'guided boost agent sync complete',
  );
  return result;
}
