// Seeds the synthetic dataset's customers/identifiers, the default active rule versions, and the
// three live-demo customers used for Circle testnet transfers. Idempotent: re-running inserts
// nothing twice (the bulk-insert helpers use ON CONFLICT DO NOTHING; the dataset is deterministic).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Db } from './index.js';
import { insertCustomerIdentifiers, insertCustomers, insertRuleVersions } from './repo.js';
import { DEFAULT_RULE_CONFIGS } from '../rules/config.js';
import { POTENTIAL_MATCH_THRESHOLD } from '../screening/provider.js';
import { DEFAULT_MULE_POLICY } from '../network/detect.js';
import { generateDataset } from '../synthetic/generate.js';
import { toMinor, type Customer } from '../domain/types.js';

const WALLETS_PATH = fileURLToPath(new URL('../../test/fixtures/circle/wallets.json', import.meta.url));

export interface SeedResult {
  customers: number;
  identifiers: number;
  ruleVersions: number;
  liveDemoCustomers: number;
}

function liveDemoCustomers(): Customer[] {
  const wallets = JSON.parse(readFileSync(WALLETS_PATH, 'utf8')) as Array<{ name: string; address: string }>;
  const createdAt = new Date().toISOString();
  return wallets.map((w) => ({
    id: `cus_live_${w.name.toLowerCase()}`, // cus_live_a/b/c
    name: `Live Demo ${w.name}`,
    segment: 'salaried',
    walletAddress: w.address.toLowerCase(),
    onboardingRisk: 'low',
    expectedMonthlyVolumeMinor: toMinor(1500, 'USDC'),
    createdAt,
  }));
}

export async function seedDatabase(db: Db): Promise<SeedResult> {
  const ds = generateDataset();
  await insertCustomers(db, ds.customers);
  await insertCustomerIdentifiers(db, ds.identifiers);
  await insertRuleVersions(db, DEFAULT_RULE_CONFIGS, 'seed');

  // Not an engine rule (CONFIG_SCHEMAS/RuleConfigs cover only structuring/velocity/pass-through),
  // so it's seeded directly rather than through insertRuleVersions.
  await db.query(
    `INSERT INTO rule_versions (id, rule_id, version, config, active, approved_by) VALUES ($1,$2,$3,$4,true,$5)
     ON CONFLICT (id) DO NOTHING`,
    ['potential_sanctions_match@1', 'potential_sanctions_match', 1, JSON.stringify({ threshold: POTENTIAL_MATCH_THRESHOLD, provider: 'synthetic-watchlist' }), 'seed'],
  );

  // Not an engine rule either (network/, not rules/); same direct-seed pattern as sanctions above.
  await db.query(
    `INSERT INTO rule_versions (id, rule_id, version, config, active, approved_by) VALUES ($1,$2,$3,$4,true,$5)
     ON CONFLICT (id) DO NOTHING`,
    ['mule_network@1', 'mule_network', 1, JSON.stringify(DEFAULT_MULE_POLICY), 'seed'],
  );

  const live = liveDemoCustomers();
  await insertCustomers(db, live);

  return {
    customers: ds.customers.length,
    identifiers: ds.identifiers.length,
    ruleVersions: Object.keys(DEFAULT_RULE_CONFIGS).length,
    liveDemoCustomers: live.length,
  };
}
