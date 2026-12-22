/**
 * Operator CLI for the outbox. DRY-RUN BY DEFAULT — nothing changes without `--apply`.
 *
 *   npm run outbox:requeue -- [--type gb_record_inbound] [--since 2026-12-22T00:00:00Z] [--id <uuid> ...] [--limit 500] [--apply]
 *       Move DEAD jobs back to pending with a fresh retry budget (e.g. after a revoked GB key is fixed).
 *       Handlers are idempotent, so a requeued job that already partly ran is safe to run again.
 *       `--apply` requires a scope (--type, --since or --id). Without --type, time-sensitive guest/agent
 *       facing types (wa_send_outbound, gb_claim, telegram_notify) are excluded: name them explicitly.
 *
 *   npm run outbox:prune -- --older-than-days 30 [--limit 10000] [--apply]
 *       Delete SUCCEEDED jobs older than N days (retention). Pending, in-progress and dead jobs are
 *       never touched.
 *
 * Reads DATABASE_URL (from the environment / an optional .env, like `db:migrate`). Prints counts only:
 * never payloads.
 */
import { fileURLToPath } from 'node:url';
import { getDb } from '../db/client.js';
import { OutboxRepo } from '../outbox/repo.js';
import type { OutboxType } from '../db/schema.js';

export interface ParsedArgs {
  command: 'requeue' | 'prune';
  apply: boolean;
  type?: OutboxType;
  since?: Date;
  ids: string[];
  limit: number;
  olderThanDays?: number;
}

export function parseArgs(argv: string[]): ParsedArgs {
  const [command, ...rest] = argv;
  if (command !== 'requeue' && command !== 'prune') throw new Error('usage: outbox-admin <requeue|prune> [options]');
  const out: ParsedArgs = { command, apply: false, ids: [], limit: command === 'prune' ? 10_000 : 500 };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    const val = () => {
      const v = rest[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === '--apply') out.apply = true;
    else if (a === '--type') out.type = val() as OutboxType;
    else if (a === '--since') {
      const d = new Date(val());
      if (Number.isNaN(d.getTime())) throw new Error('--since must be an ISO timestamp');
      out.since = d;
    } else if (a === '--id') out.ids.push(val());
    else if (a === '--limit') out.limit = Math.max(1, Math.min(100_000, Number(val()) || 0));
    else if (a === '--older-than-days') out.olderThanDays = Number(val());
    else throw new Error(`unknown option ${a}`);
  }
  if (command === 'prune' && !(typeof out.olderThanDays === 'number' && out.olderThanDays >= 1)) {
    throw new Error('prune requires --older-than-days N (N >= 1)');
  }
  // A blanket "requeue everything" is one typo away from resending old guest replies. Applying a
  // requeue must be scoped by at least one filter.
  if (command === 'requeue' && out.apply && !out.type && !out.since && out.ids.length === 0) {
    throw new Error('requeue --apply needs a scope: --type, --since or --id (run without --apply to preview)');
  }
  return out;
}

/**
 * Time-sensitive, guest/agent-facing work. Resurrecting it late can send a guest a reply hours or days
 * after it was written (wa_send_outbound), or flood agents with stale notices (gb_claim gives up with a
 * "NOT sent" message once past its max age; telegram_notify). Requeued only when named with --type
 * or targeted by --id — never swept up by a --since-only requeue.
 */
export const TIME_SENSITIVE_TYPES: readonly OutboxType[] = ['wa_send_outbound', 'gb_claim', 'telegram_notify'];

export async function run(args: ParsedArgs, repo: OutboxRepo, now: Date = new Date()): Promise<string> {
  const mode = args.apply ? 'APPLIED' : 'DRY RUN (add --apply to change anything)';
  if (args.command === 'requeue') {
    const sweep = !args.type && args.ids.length === 0; // a --since-only (or preview-all) requeue
    const r = await repo.requeueDead({
      ...(args.type ? { type: args.type } : {}),
      ...(args.since ? { since: args.since } : {}),
      ids: args.ids,
      limit: args.limit,
      ...(sweep ? { excludeTypes: TIME_SENSITIVE_TYPES } : {}),
    }, args.apply);
    const note = sweep ? ` (excluded time-sensitive types: ${TIME_SENSITIVE_TYPES.join(', ')} — name one with --type to include it)` : '';
    return `${mode}: ${r.matched} dead job(s) matched; ${r.requeued} requeued.${note}`;
  }
  const cutoff = new Date(now.getTime() - args.olderThanDays! * 86_400_000);
  const r = await repo.pruneSucceeded(cutoff, args.apply, args.limit);
  return `${mode}: ${r.matched} succeeded job(s) older than ${cutoff.toISOString()}; ${r.deleted} deleted.`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = parseArgs(process.argv.slice(2));
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  const handle = await getDb({ DATABASE_URL: url });
  try {
    console.log(await run(args, new OutboxRepo(handle.db)));
  } finally {
    await handle.close();
  }
}
