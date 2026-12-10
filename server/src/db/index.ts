// Database access behind a tiny interface so the same code runs on Neon (pg) in deployment
// and on an embedded Postgres (PGlite) locally and in tests.
import { mkdir, readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type { Pool } from 'pg';

export interface Db {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  /** Runs multiple statements (migrations). No parameters. */
  exec(sql: string): Promise<void>;
  /** Runs fn inside a transaction; rolls back if it throws. */
  transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** Embedded Postgres. dataDir undefined = in-memory (tests). */
export async function openPglite(dataDir?: string): Promise<Db> {
  const { PGlite } = await import('@electric-sql/pglite');
  // bug fix: PGlite's NodeFS does a non-recursive mkdirSync(dataDir), so a fresh checkout with no
  // .data/ parent dir throws ENOENT. Create the full path first.
  if (dataDir) await mkdir(dataDir, { recursive: true });
  const pg = dataDir ? new PGlite(dataDir) : new PGlite();
  await pg.waitReady;
  const wrap = (q: { query: typeof pg.query; exec: typeof pg.exec }): Db => ({
    async query<T>(sql: string, params: unknown[] = []) {
      const res = await q.query<T>(sql, params as never[]);
      return res.rows as T[];
    },
    async exec(sql: string) {
      await q.exec(sql);
    },
    async transaction<T>(fn: (tx: Db) => Promise<T>) {
      return pg.transaction(async (t) => fn(wrap(t as never)));
    },
    async close() {
      await pg.close();
    },
  });
  return wrap(pg);
}

/** Hosted Postgres (Neon). */
export async function openPg(connectionString: string): Promise<Db> {
  const { default: pgLib } = await import('pg');
  // BIGINT (int8) as JS number: all money values are asserted to be safe integers.
  pgLib.types.setTypeParser(20, (v: string) => {
    const n = Number(v);
    if (!Number.isSafeInteger(n)) throw new Error(`BIGINT out of safe range: ${v}`);
    return n;
  });
  const pool = new pgLib.Pool({
    connectionString,
    max: 5,
    ssl: { rejectUnauthorized: true },
    keepAlive: true,
    idleTimeoutMillis: 30_000, // recycle idle connections before a hosted DB (Neon autosuspend) drops them
  });
  // A dropped idle connection emits 'error' on the pool; unhandled, it kills the process. The pool
  // discards that client and opens a new one on the next query, so logging is enough.
  pool.on('error', (e) => console.error(`db: idle connection error (recovered): ${e.message}`));
  const fromClient = (c: { query: Pool['query'] }): Omit<Db, 'transaction' | 'close'> => ({
    async query<T>(sql: string, params: unknown[] = []) {
      const res = await c.query(sql, params);
      return res.rows as T[];
    },
    async exec(sql: string) {
      await c.query(sql);
    },
  });
  const db: Db = {
    ...fromClient(pool),
    async transaction<T>(fn: (tx: Db) => Promise<T>) {
      const client = await pool.connect();
      let broken: Error | undefined;
      try {
        await client.query('BEGIN');
        const tx: Db = { ...fromClient(client as never), transaction: (f) => f(tx), close: async () => {} };
        const out = await fn(tx);
        await client.query('COMMIT');
        return out;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {}); // connection may already be gone
        broken = e instanceof Error ? e : new Error(String(e));
        throw e;
      } finally {
        client.release(broken); // a broken client is destroyed, not returned to the pool
      }
    },
    async close() {
      await pool.end();
    },
  };
  return db;
}

export async function openDb(): Promise<Db> {
  const url = process.env.DATABASE_URL;
  return url ? openPg(url) : openPglite(process.env.PGLITE_DIR ?? '.data/pglite');
}

const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations');

/** Applies every migrations/*.sql file not yet recorded, in filename order. Idempotent. */
export async function migrate(db: Db): Promise<string[]> {
  await db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  const done = new Set((await db.query<{ name: string }>('SELECT name FROM schema_migrations')).map((r) => r.name));
  const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort();
  const applied: string[] = [];
  for (const f of files) {
    if (done.has(f)) continue;
    const sql = await readFile(path.join(MIGRATIONS_DIR, f), 'utf8');
    await db.transaction(async (tx) => {
      await tx.exec(sql);
      await tx.query('INSERT INTO schema_migrations (name) VALUES ($1)', [f]);
    });
    applied.push(f);
  }
  return applied;
}
