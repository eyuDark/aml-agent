// Seeds the local/dev database. Safe to re-run (idempotent).
import { env } from '../src/env.js';
import { migrate, openDb } from '../src/db/index.js';
import { hasLiveLock } from '../src/db/lock.js';
import { seedDatabase } from '../src/db/seed.js';

if (!env.DATABASE_URL && hasLiveLock()) {
  console.error('Refusing to seed: .data/server.lock names a running server (PGlite is single-process). Stop it first.');
  process.exit(1);
}

const db = await openDb();
await migrate(db);
const result = await seedDatabase(db);
console.log(
  `seeded: ${result.customers} customers, ${result.identifiers} identifiers, ` +
    `${result.ruleVersions} rule versions, ${result.liveDemoCustomers} live demo customers`,
);
await db.close();
