import type { AgentsRepo } from '../../db/agents.repo.js';

export interface AgentEmailResolverDeps {
  /** Agent registry (M1). The replying chat is resolved to a registered agent's email. */
  agents?: AgentsRepo;
  /** Explicit override (GUIDED_BOOST_AGENT_EMAIL); wins over discovery. */
  agentEmail?: string;
  /** Lazy discovery from GB (AgentIdentityResolver.getAgentEmail); must not throw. */
  resolveAgentEmail?: () => Promise<string | undefined>;
  /** The primary authorized agent chat (David), used for the back-compat fallback. */
  agentChatId?: string;
}

/**
 * Resolve the Telegram chat that authored a reply to the agent's Guided Boost email.
 *
 *   1. If the reply chat maps to an ACTIVE registered agent -> that agent's email.
 *   2. Else, back-compat: the override/discovered PRIMARY email, but only when the reply came from the
 *      primary chat (or there is no reply chat at all).
 *   3. Otherwise (unknown / inactive / unauthorized chat) -> undefined (anonymous).
 *
 * Never throws: a registry or discovery failure resolves to undefined so callers can proceed.
 */
export async function resolveReplyingAgentEmail(
  deps: AgentEmailResolverDeps,
  replyChatId?: string,
): Promise<string | undefined> {
  let agentEmail: string | undefined;
  if (replyChatId && deps.agents) {
    try {
      const agent = await deps.agents.findByChatId(String(replyChatId));
      if (agent?.active) agentEmail = agent.agentEmail;
    } catch {
      agentEmail = undefined; // registry lookup failure must not block the caller
    }
  }
  if (!agentEmail) {
    const fromPrimaryAgent =
      !replyChatId || !deps.agentChatId || String(replyChatId) === String(deps.agentChatId);
    if (fromPrimaryAgent) {
      agentEmail = deps.agentEmail;
      if (!agentEmail && deps.resolveAgentEmail) {
        try { agentEmail = await deps.resolveAgentEmail(); } catch { agentEmail = undefined; }
      }
    }
  }
  return agentEmail;
}
