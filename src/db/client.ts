import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres';
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import * as schema from './schema.js';

export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

export type DbHandle =
  | { driver: 'pg'; db: Db; raw: pg.Pool; close: () => Promise<void> }
  | { driver: 'pglite'; db: Db; raw: PGlite; close: () => Promise<void> };

const PG_URL = /^postgres(ql)?:\/\//;

export interface DbOptions {
  /** Server-side cap per statement. A hung query (lock wait, failover) errors instead of stalling a job. */
  statementTimeoutMs?: number;
  /** Cap on opening a connection / waiting for a free one in the pool. */
  connectionTimeoutMs?: number;
  /** Receives background pool errors (idle client dropped by a failover). Never contains secrets. */
  onPoolError?: (err: Error) => void;
}

/** Pool settings, exported for tests. Defaults: 15s statements, 5s connect. */
export function poolConfig(url: string, o: DbOptions = {}): pg.PoolConfig {
  const statement = o.statementTimeoutMs ?? 15_000;
  return {
    connectionString: url,
    max: 10,
    connectionTimeoutMillis: o.connectionTimeoutMs ?? 5_000,
    statement_timeout: statement,
    // Client-side backstop if the server never answers at all (statement_timeout is server-enforced).
    query_timeout: statement + 5_000,
    // A transaction left open by a crashed handler must not hold locks indefinitely.
    idle_in_transaction_session_timeout: Math.max(2 * statement, 30_000),
    application_name: 'messaging-service',
  };
}

/** node-postgres for postgres:// URLs; otherwise in-process PGlite (memory:// or a file path). */
export async function getDb(config: { DATABASE_URL: string }, opts: DbOptions = {}): Promise<DbHandle> {
  const url = config.DATABASE_URL;
  if (PG_URL.test(url)) {
    const raw = new pg.Pool(poolConfig(url, opts));
    // Without a listener, an idle client's error (DB restart, failover, network blip) is an uncaught
    // 'error' event that crashes the process. pg removes the broken client itself; we just record it.
    raw.on('error', (err) => {
      if (opts.onPoolError) opts.onPoolError(err);
    });
    const db = drizzlePg(raw, { schema }) as unknown as Db;
    return { driver: 'pg', db, raw, close: () => raw.end() };
  }
  const raw = new PGlite(url === 'memory://' ? undefined : url);
  await raw.waitReady;
  const db = drizzlePglite(raw, { schema }) as unknown as Db;
  return { driver: 'pglite', db, raw, close: () => raw.close() };
}
