// Empties every application table (schema and migrations kept) — for re-seeding a hosted demo DB.
// TRUNCATE is a table-level operation, so the audit log's row-level append-only trigger doesn't
// apply: this is an explicit operator reset of demo data, not something the app can do.
import { openDb } from '../src/db/index.js';

if (!process.argv.includes('--yes')) {
  console.error('This deletes ALL data in the configured database. Re-run with --yes to confirm.');
  process.exit(1);
}
const db = await openDb();
const tables = (
  await db.query<{ tablename: string }>(
    `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'schema_migrations'`,
  )
).map((r) => r.tablename);
await db.exec(`TRUNCATE ${tables.map((t) => `"${t}"`).join(', ')} RESTART IDENTITY CASCADE`);
console.log(`reset: truncated ${tables.length} tables`);
await db.close();
