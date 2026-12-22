import type { Logger } from 'pino';
import type { AgentsRepo } from '../db/agents.repo.js';
import type { GuidedBoostClient } from '../guidedboost/client.js';
import { syncAgentsFromGuidedBoost } from './sync-agents.js';

export interface RefreshRegistryDeps {
  gb: Pick<GuidedBoostClient, 'getAgentMessagingSettings'>;
  agents: AgentsRepo;
  brand?: string;
  logger?: Logger;
  /** GUIDED_BOOST_AGENT_EMAIL, when configured (authoritative). */
  configuredPrimaryEmail?: string;
  /** Best-effort discovery of the primary agent's email (GB roster). Must not throw. */
  discoverPrimaryEmail?: () => Promise<string | undefined>;
  /** The primary agent's Telegram chat (TELEGRAM_AGENT_CHAT_ID or discovered). */
  primaryChatId?: string;
  /** ADMIN_AGENT_EMAILS. */
  adminEmails: string[];
}

export interface RefreshRegistryResult {
  rosterOk: boolean;
  deactivated: number;
  revokedAdmins: string[];
  primaryEmail?: string;
}

/**
 * Bring the local agent registry in line with Guided Boost and configuration. Runs at boot AND on a
 * timer, so revocation takes effect without a restart:
 *  - roster: GB is the source of truth; disabled/removed GB agents are deactivated (only after a
 *    complete, successful pull — a failed or empty pull never deactivates anyone);
 *  - primary agent: backfilled from config and kept active when GB's roster omits them;
 *  - admins: exactly {primary} ∪ ADMIN_AGENT_EMAILS. Others lose admin — but only when the primary is
 *    known, so a transient lookup failure can never leave the service with no admin.
 * Never throws.
 */
export async function refreshAgentRegistry(d: RefreshRegistryDeps): Promise<RefreshRegistryResult> {
  const out: RefreshRegistryResult = { rosterOk: false, deactivated: 0, revokedAdmins: [] };
  try {
    const sync = await syncAgentsFromGuidedBoost({ gb: d.gb, agents: d.agents, ...(d.brand ? { brand: d.brand } : {}), ...(d.logger ? { logger: d.logger } : {}) });
    out.rosterOk = sync.ok;
    out.deactivated = sync.deactivated;
    const primaryEmail = d.configuredPrimaryEmail ?? (await d.discoverPrimaryEmail?.().catch(() => undefined));
    out.primaryEmail = primaryEmail;
    if (primaryEmail && d.primaryChatId) {
      // Reclaim the configured identity ONLY when a successful roster pull did not list them; respect an
      // explicit GB enabled:false otherwise (the sync already wrote it).
      const absentFromRoster = sync.ok && !sync.seenEmails.includes(primaryEmail);
      await d.agents.ensureConfiguredAgent({
        agentEmail: primaryEmail,
        telegramChatId: d.primaryChatId,
        isAdmin: true,
        reactivate: absentFromRoster,
      });
    }
    const admins = [...(primaryEmail ? [primaryEmail] : []), ...d.adminEmails];
    const { revoked } = await d.agents.reconcileAdmins(admins, { revokeOthers: Boolean(primaryEmail) });
    out.revokedAdmins = revoked;
  } catch (err) {
    d.logger?.warn({ event: 'agent_registry_refresh_failed', err: (err as Error).message }, 'agent registry refresh failed (non-fatal; registry unchanged)');
  }
  return out;
}
