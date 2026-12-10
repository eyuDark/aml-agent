// Replays the generated synthetic history through ingest()+detect, then checks it reproduces
// exactly what evaluateAll() computes in memory (the M4 replay/evaluate equivalence demo).
import { env } from '../src/env.js';
import { migrate, openDb } from '../src/db/index.js';
import { hasLiveLock } from '../src/db/lock.js';
import { InProcessQueue } from '../src/pipeline/in-process.js';
import { registerWorkers } from '../src/pipeline/workers/index.js';
import { SyntheticWatchlistProvider } from '../src/screening/synthetic.js';
import { replayTransactions } from '../src/ingest/replay.js';
import { generateDataset } from '../src/synthetic/generate.js';
import { evaluateAll } from '../src/rules/engine.js';
import { loadActiveRuleConfigs } from '../src/db/repo.js';

// The replay == evaluateAll check only covers the pure rule engine; potential_sanctions_match is
// produced by the screen worker (DB/provider lookups), not evaluateAll.
const ENGINE_RULE_IDS = new Set(['structuring', 'velocity_spike', 'rapid_pass_through']);

function parseArgs(argv: string[]): { mode: 'instant' | 'paced'; rate?: number } {
  let mode: 'instant' | 'paced' = 'instant';
  let rate: number | undefined;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--mode') mode = argv[++i] as 'instant' | 'paced';
    else if (argv[i] === '--rate') rate = Number(argv[++i]);
  }
  return { mode, rate };
}

const { mode, rate } = parseArgs(process.argv.slice(2));

if (!env.DATABASE_URL && hasLiveLock()) {
  console.error('Refusing to replay: .data/server.lock names a running server (PGlite is single-process). Stop it first.');
  process.exit(1);
}

const db = await openDb();
await migrate(db);

const [customerCountRow] = await db.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM customers');
if (!customerCountRow?.count) {
  console.error('No customers found. Run `npm run seed` first.');
  process.exit(1);
}

const queue = new InProcessQueue(db);
registerWorkers(queue, { screeningProvider: new SyntheticWatchlistProvider() });

const ds = generateDataset();
console.log(`Replaying ${ds.transactions.length} transactions (${mode} mode)...`);
const started = performance.now();
await replayTransactions(db, queue, ds.transactions, { mode, ratePerSec: rate });
await queue.drain();
const ms = Math.round(performance.now() - started);

const [txCountRow] = await db.query<{ txCount: number }>(
  `SELECT COUNT(*)::int AS "txCount" FROM transactions WHERE status = 'complete'`,
);
const txCount = txCountRow?.txCount ?? 0;
const alertRows = await db.query<{ rule_version_id: string; dedupe_key: string }>('SELECT rule_version_id, dedupe_key FROM alerts');
const byRule: Record<string, number> = {};
for (const r of alertRows) {
  const ruleId = r.rule_version_id.split('@')[0]!;
  byRule[ruleId] = (byRule[ruleId] ?? 0) + 1;
}

console.log(`Done in ${ms} ms: ${txCount} complete transactions.`);
console.log(`Alerts: ${alertRows.length} ${JSON.stringify(byRule)}`);

const sanctionsCustomers = await db.query<{ customer_id: string }>(
  `SELECT DISTINCT customer_id FROM alerts WHERE rule_version_id LIKE 'potential_sanctions_match@%' ORDER BY customer_id`,
);
console.log(`Sanctions matches: ${sanctionsCustomers.map((r) => r.customer_id).join(', ') || '(none)'}`);

const configs = await loadActiveRuleConfigs(db);
const expected = evaluateAll(ds.customers, ds.transactions, configs);
const expectedKeys = new Set(expected.map((a) => a.dedupeKey));
const actualKeys = new Set(
  alertRows.filter((a) => ENGINE_RULE_IDS.has(a.rule_version_id.split('@')[0]!)).map((a) => a.dedupe_key),
);

const missing = [...expectedKeys].filter((k) => !actualKeys.has(k));
const extra = [...actualKeys].filter((k) => !expectedKeys.has(k));
if (missing.length === 0 && extra.length === 0) {
  console.log('replay == evaluateAll: OK');
} else {
  console.log(`replay != evaluateAll: ${missing.length} missing, ${extra.length} extra`);
  if (missing.length) console.log('  missing:', missing.slice(0, 20));
  if (extra.length) console.log('  extra:', extra.slice(0, 20));
}

await db.close();
