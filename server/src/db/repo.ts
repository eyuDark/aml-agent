// Row mappers for customers/transactions/active rule configs, plus bulk-insert helpers reused
// by tests and by scripts/seed.ts.
import type { Db } from './index.js';
import type { Customer, CustomerIdentifier, RiskRating, Segment, Transaction } from '../domain/types.js';
import { CONFIG_SCHEMAS, type RuleConfigs } from '../rules/config.js';

function toIso(v: Date | string): string {
  return v instanceof Date ? v.toISOString() : new Date(v).toISOString();
}

interface CustomerRow {
  id: string;
  name: string;
  segment: string;
  wallet_address: string;
  onboarding_risk: string;
  expected_monthly_volume_minor: number;
  employer_name: string | null;
  created_at: Date | string;
}

function mapCustomer(row: CustomerRow): Customer {
  return {
    id: row.id,
    name: row.name,
    segment: row.segment as Segment,
    walletAddress: row.wallet_address,
    onboardingRisk: row.onboarding_risk as RiskRating,
    expectedMonthlyVolumeMinor: row.expected_monthly_volume_minor,
    employerName: row.employer_name ?? undefined,
    createdAt: toIso(row.created_at),
  };
}

export async function loadCustomer(db: Db, id: string): Promise<Customer | null> {
  const rows = await db.query<CustomerRow>('SELECT * FROM customers WHERE id = $1', [id]);
  return rows[0] ? mapCustomer(rows[0]) : null;
}

interface TransactionRow {
  id: string;
  provider: string;
  payment_key: string;
  customer_id: string;
  direction: string;
  counterparty_name: string;
  counterparty_address: string;
  amount_minor: number;
  fee_minor: number;
  currency: string;
  status: string;
  occurred_at: Date | string;
  memo: string | null;
}

function mapTransaction(row: TransactionRow): Transaction {
  return {
    id: row.id,
    provider: row.provider,
    paymentKey: row.payment_key,
    customerId: row.customer_id,
    direction: row.direction as Transaction['direction'],
    counterpartyName: row.counterparty_name,
    counterpartyAddress: row.counterparty_address,
    amountMinor: row.amount_minor,
    feeMinor: row.fee_minor,
    currency: row.currency as Transaction['currency'],
    status: row.status as Transaction['status'],
    occurredAt: toIso(row.occurred_at),
    memo: row.memo ?? undefined,
  };
}

/** Rules only ever see completed payments. */
export async function loadTransactions(db: Db, customerId: string): Promise<Transaction[]> {
  const rows = await db.query<TransactionRow>(
    `SELECT * FROM transactions WHERE customer_id = $1 AND status = 'complete' ORDER BY occurred_at, id`,
    [customerId],
  );
  return rows.map(mapTransaction);
}

/** Bulk form of loadCustomer, for in-memory batch jobs (backtesting). */
export async function loadAllCustomers(db: Db): Promise<Customer[]> {
  const rows = await db.query<CustomerRow>('SELECT * FROM customers');
  return rows.map(mapCustomer);
}

/** Bulk form of loadTransactions, for in-memory batch jobs (backtesting). Completed payments only. */
export async function loadAllCompleteTransactions(db: Db): Promise<Transaction[]> {
  const rows = await db.query<TransactionRow>(`SELECT * FROM transactions WHERE status = 'complete' ORDER BY occurred_at, id`);
  return rows.map(mapTransaction);
}

/** Loads the one active version of every rule the engine evaluates. Never falls back to defaults:
 *  a rule with no active row is a configuration error, not a reason to guess. */
export async function loadActiveRuleConfigs(db: Db): Promise<RuleConfigs> {
  const rows = await db.query<{ rule_id: string; version: number; config: unknown }>(
    'SELECT rule_id, version, config FROM rule_versions WHERE active',
  );
  const byRule = new Map(rows.map((r) => [r.rule_id, r]));
  const out: Record<string, { version: number; config: unknown }> = {};
  for (const ruleId of Object.keys(CONFIG_SCHEMAS) as (keyof typeof CONFIG_SCHEMAS)[]) {
    const row = byRule.get(ruleId);
    if (!row) throw new Error(`loadActiveRuleConfigs: no active rule_versions row for '${ruleId}'`);
    const config = CONFIG_SCHEMAS[ruleId].parse(row.config);
    out[ruleId] = { version: row.version, config };
  }
  return out as unknown as RuleConfigs;
}

/** Generic form of loadActiveRuleConfigs for rules outside the engine's CONFIG_SCHEMAS (e.g.
 *  potential_sanctions_match, mule_network): no schema validation, just the active row, or null
 *  if none is active. */
export async function loadActiveRuleVersion(db: Db, ruleId: string): Promise<{ version: number; config: unknown } | null> {
  const rows = await db.query<{ version: number; config: unknown }>(
    'SELECT version, config FROM rule_versions WHERE rule_id = $1 AND active',
    [ruleId],
  );
  return rows[0] ?? null;
}

// ---- Bulk-insert helpers (tests, scripts/seed.ts) -----------------------------------------

function placeholders(rowIndex: number, cols: number): string {
  const base = rowIndex * cols;
  return `(${Array.from({ length: cols }, (_, j) => `$${base + j + 1}`).join(',')})`;
}

export async function insertCustomers(db: Db, customers: Customer[]): Promise<void> {
  if (customers.length === 0) return;
  const cols = 8;
  const values: unknown[] = [];
  const rows = customers.map((c, i) => {
    values.push(c.id, c.name, c.segment, c.walletAddress, c.onboardingRisk, c.expectedMonthlyVolumeMinor, c.employerName ?? null, c.createdAt);
    return placeholders(i, cols);
  });
  await db.query(
    `INSERT INTO customers (id, name, segment, wallet_address, onboarding_risk, expected_monthly_volume_minor, employer_name, created_at)
     VALUES ${rows.join(',')}
     ON CONFLICT (id) DO NOTHING`,
    values,
  );
}

/** Idempotent: re-running a seed with the same (deterministic) dataset inserts nothing twice. */
export async function insertCustomerIdentifiers(db: Db, identifiers: CustomerIdentifier[]): Promise<void> {
  if (identifiers.length === 0) return;
  const cols = 3;
  const values: unknown[] = [];
  const rows = identifiers.map((ident, i) => {
    values.push(ident.customerId, ident.type, ident.valueHash);
    return placeholders(i, cols);
  });
  await db.query(
    `INSERT INTO customer_identifiers (customer_id, type, value_hash) VALUES ${rows.join(',')}
     ON CONFLICT DO NOTHING`,
    values,
  );
}

// Collapsed TxStatus -> the lifecycle rank transactions.status_rank requires. Synthetic/replay
// data is always 'complete'; pending/failed ranks are placeholders for ingest-produced rows.
const STATUS_RANK: Record<Transaction['status'], number> = { pending: 1, complete: 6, failed: 7 };

export async function insertTransactions(db: Db, transactions: Transaction[]): Promise<void> {
  if (transactions.length === 0) return;
  const cols = 14;
  const values: unknown[] = [];
  const rows = transactions.map((t, i) => {
    values.push(
      t.id,
      t.provider,
      t.paymentKey,
      t.customerId,
      t.direction,
      t.counterpartyName,
      t.counterpartyAddress,
      t.amountMinor,
      t.feeMinor,
      t.currency,
      t.status,
      STATUS_RANK[t.status],
      t.occurredAt,
      t.memo ?? null,
    );
    return placeholders(i, cols);
  });
  await db.query(
    `INSERT INTO transactions
       (id, provider, payment_key, customer_id, direction, counterparty_name, counterparty_address,
        amount_minor, fee_minor, currency, status, status_rank, occurred_at, memo)
     VALUES ${rows.join(',')}`,
    values,
  );
}

/** Inserts every rule in `configs` as its (one) active, approved version. */
export async function insertRuleVersions(db: Db, configs: RuleConfigs, approvedBy = 'seed'): Promise<void> {
  const entries = Object.entries(configs) as [string, { version: number; config: unknown }][];
  if (entries.length === 0) return;
  const cols = 6;
  const values: unknown[] = [];
  const rows = entries.map(([ruleId, { version, config }], i) => {
    values.push(`${ruleId}@${version}`, ruleId, version, JSON.stringify(config), true, approvedBy);
    return placeholders(i, cols);
  });
  await db.query(
    `INSERT INTO rule_versions (id, rule_id, version, config, active, approved_by) VALUES ${rows.join(',')}
     ON CONFLICT (id) DO NOTHING`,
    values,
  );
}
