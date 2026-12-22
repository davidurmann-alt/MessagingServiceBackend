import { fileURLToPath } from 'node:url';
import { migrate as migratePg } from 'drizzle-orm/node-postgres/migrator';
import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres';
import { migrate as migratePglite } from 'drizzle-orm/pglite/migrator';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { PgliteDatabase } from 'drizzle-orm/pglite';
import { getDb, type DbHandle } from './client.js';

const migrationsFolder = fileURLToPath(new URL('../../drizzle', import.meta.url));

/** Arbitrary, stable key for this service's migration lock (pg_advisory_lock takes a bigint). */
export const MIGRATION_LOCK_KEY = 7_412_902_001;

/**
 * Apply pending migrations. On Postgres this runs on ONE dedicated connection that:
 *  - holds a session advisory lock, so instances booting together (zero-downtime deploys, scaling)
 *    migrate one at a time — the second waits, then finds nothing to do;
 *  - disables statement_timeout, because the pool's runtime cap (sized for app queries) would fail a
 *    legitimately long migration such as an index build.
 */
export async function runMigrations(handle: DbHandle): Promise<void> {
  if (handle.driver === 'pg') {
    const client = await handle.raw.connect();
    try {
      await client.query('set statement_timeout = 0');
      await client.query('select pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
      try {
        await migratePg(drizzlePg(client) as unknown as NodePgDatabase, { migrationsFolder });
      } finally {
        await client.query('select pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
      }
    } finally {
      client.release();
    }
  } else {
    await migratePglite(handle.db as unknown as PgliteDatabase, { migrationsFolder });
  }
}

// CLI: `tsx src/db/migrate.ts`
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  const handle = await getDb({ DATABASE_URL: url });
  await runMigrations(handle);
  await handle.close();
}
