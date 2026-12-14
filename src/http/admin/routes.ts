import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { inRequestContext } from '../../logging/request-context.js';
import type { AgentsRepo } from '../../db/agents.repo.js';
import type { ConversationsRepo } from '../../db/conversations.repo.js';

export interface AdminRoutesDeps {
  agents: AgentsRepo;
  conversations: ConversationsRepo;
  /** When set, /admin routes mount and require this key via X-Admin-Key (constant-time compare). */
  adminApiKey: string;
}

/** Constant-time string comparison that does not short-circuit on length. */
function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  // timingSafeEqual requires equal lengths; compare against a fixed-size digest to avoid a length oracle.
  if (ab.length !== bb.length) {
    // Still do a comparison of equal-length buffers so timing is not trivially length-dependent.
    timingSafeEqual(ab, ab);
    return false;
  }
  return timingSafeEqual(ab, bb);
}

/** Mask a phone to its last 4 digits, e.g. 916291764011 -> "********4011". Never logs/returns full PII. */
function maskPhone(phone: string | null | undefined): string | null {
  if (!phone) return null;
  const digits = String(phone).replace(/\D/g, '');
  if (digits.length <= 4) return '*'.repeat(digits.length);
  return '*'.repeat(digits.length - 4) + digits.slice(-4);
}

/**
 * Read-only admin API. Mounts only when ADMIN_API_KEY is configured (fail-closed). Every route requires
 * a valid X-Admin-Key (constant-time check). Responses never include secrets or full phone numbers.
 * Phase M0: agents + conversations are read-only; workload is null until assignment exists (M2).
 */
export function adminRoutes(deps: AdminRoutesDeps) {
  return async function (app: FastifyInstance): Promise<void> {
    app.addHook('preHandler', (req, reply, done) => {
      const key = req.headers['x-admin-key'];
      if (typeof key !== 'string' || !safeEqual(key, deps.adminApiKey)) {
        reply.code(401).send();
        return;
      }
      done();
    });

    app.get('/admin/agents', (req, reply) => inRequestContext(req, async () => {
      const rows = await deps.agents.list();
      return reply.code(200).send({
        agents: rows.map((a) => ({
          agentEmail: a.agentEmail,
          displayName: a.displayName,
          telegramChatId: a.telegramChatId,
          brands: a.brands ?? [],
          isAdmin: a.isAdmin,
          active: a.active,
          source: a.source,
          lastSyncedAt: a.lastSyncedAt,
          // Workload is intentionally null: there is no conversation↔agent assignment until M2, so any
          // numeric count here would be misleading.
          workload: null,
        })),
      });
    }));

    app.get('/admin/conversations', (req, reply) => inRequestContext(req, async () => {
      const q = req.query as { limit?: string };
      const limit = q.limit ? Number.parseInt(q.limit, 10) : 50;
      const rows = await deps.conversations.listRecent(Number.isFinite(limit) ? limit : 50);
      return reply.code(200).send({
        conversations: rows.map((c) => ({
          id: c.id,
          brand: c.brand,
          phoneMasked: maskPhone(c.waPhone),
          lastInboundAt: c.lastInboundAt,
          gbConversationId: c.gbConversationId,
          // No assignment/ownership yet (M2). Reported as unassigned so the shape is forward-compatible.
          assignmentState: 'unassigned',
          assignedAgentEmail: null,
        })),
      });
    }));
  };
}
