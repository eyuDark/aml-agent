// Backtests a proposed rule config against live history, entirely in memory: no alerts are
// written, only the backtest_runs row recording the comparison. See HANDOFF.md M10.
import { randomUUID } from 'node:crypto';
import type { Db } from '../db/index.js';
import { loadActiveRuleConfigs, loadAllCompleteTransactions, loadAllCustomers } from '../db/repo.js';
import { evaluateAll } from '../rules/engine.js';
import { CONFIG_SCHEMAS, type RuleConfigs } from '../rules/config.js';
import { generateDataset, type ScenarioLabel } from '../synthetic/generate.js';
import type { BacktestResult } from '../api/contract.js';

export type EngineRuleId = keyof typeof CONFIG_SCHEMAS;

export function isEngineRule(ruleId: string): ruleId is EngineRuleId {
  return ruleId in CONFIG_SCHEMAS;
}

/** Version-agnostic form of a dedupeKey (`rule:vN:customer:anchor` -> `rule:customer:anchor`), so
 *  alerts from different rule versions compare as the same detection. */
export function stripVersion(dedupeKey: string): string {
  return dedupeKey.replace(/:v\d+:/, ':');
}

/** Customers in any planted scenario with a non-empty expectedRules list. */
export function suspiciousCustomerIds(labels: ScenarioLabel[]): Set<string> {
  return new Set(labels.filter((l) => l.expectedRules.length > 0).flatMap((l) => l.customerIds));
}

export interface AlertKey {
  key: string;
  customerId: string;
}

export interface AlertKeyDiff {
  added: { key: string; customerId: string }[];
  removed: { key: string; customerId: string; benign: boolean }[];
  falsePositivesAvoided: number;
  newlyMissed: { scenario: string; customerId: string }[];
}

/** Pure diff between a live (currently persisted) and proposed (in-memory) set of alert keys for
 *  one rule. Pulled out of runBacktest so it can be unit-tested without a database. */
export function diffAlertKeys(live: AlertKey[], proposed: AlertKey[], labels: ScenarioLabel[], ruleId: string): AlertKeyDiff {
  const liveKeys = new Set(live.map((a) => a.key));
  const proposedKeys = new Set(proposed.map((a) => a.key));
  const liveCustomers = new Set(live.map((a) => a.customerId));
  const proposedCustomers = new Set(proposed.map((a) => a.customerId));
  const suspicious = suspiciousCustomerIds(labels);

  const added = dedupeByKey(proposed.filter((a) => !liveKeys.has(a.key))).map((a) => ({ key: a.key, customerId: a.customerId }));
  const removed = dedupeByKey(live.filter((a) => !proposedKeys.has(a.key))).map((a) => ({
    key: a.key,
    customerId: a.customerId,
    benign: !suspicious.has(a.customerId),
  }));
  const falsePositivesAvoided = removed.filter((r) => r.benign).length;

  const newlyMissed: { scenario: string; customerId: string }[] = [];
  for (const label of labels) {
    if (!(label.expectedRules as string[]).includes(ruleId)) continue;
    for (const customerId of label.customerIds) {
      if (liveCustomers.has(customerId) && !proposedCustomers.has(customerId)) newlyMissed.push({ scenario: label.scenario, customerId });
    }
  }

  return { added, removed, falsePositivesAvoided, newlyMissed };
}

function dedupeByKey(keys: AlertKey[]): AlertKey[] {
  const seen = new Map<string, AlertKey>();
  for (const k of keys) if (!seen.has(k.key)) seen.set(k.key, k);
  return [...seen.values()];
}

/** Runs ruleId's engine with proposedConfig in place of its active config, over every customer's
 *  full complete-transaction history, and diffs the result against currently live alerts of that
 *  rule (any version). Writes only the backtest_runs row; never touches alerts. `proposedConfig`
 *  must already be validated against CONFIG_SCHEMAS[ruleId] by the caller (the API route does this
 *  so it can return 400 on failure). */
export async function runBacktest(
  db: Db,
  ruleId: EngineRuleId,
  proposedConfig: Record<string, number>,
  now: Date = new Date(),
): Promise<BacktestResult> {
  const activeConfigs = await loadActiveRuleConfigs(db);
  const baseVersionId = `${ruleId}@${activeConfigs[ruleId].version}`;
  const proposedConfigs = {
    ...activeConfigs,
    [ruleId]: { version: activeConfigs[ruleId].version, config: proposedConfig },
  } as RuleConfigs;

  const [customers, transactions, liveRows] = await Promise.all([
    loadAllCustomers(db),
    loadAllCompleteTransactions(db),
    db.query<{ dedupe_key: string; customer_id: string }>(`SELECT dedupe_key, customer_id FROM alerts WHERE rule_version_id LIKE $1`, [`${ruleId}@%`]),
  ]);

  const proposedCandidates = evaluateAll(customers, transactions, proposedConfigs).filter((c) => c.ruleId === ruleId);
  const live: AlertKey[] = liveRows.map((r) => ({ key: stripVersion(r.dedupe_key), customerId: r.customer_id }));
  const proposed: AlertKey[] = proposedCandidates.map((c) => ({ key: stripVersion(c.dedupeKey), customerId: c.customerId }));

  const { labels } = generateDataset();
  const diff = diffAlertKeys(live, proposed, labels, ruleId);

  const occurredAts = transactions.map((t) => t.occurredAt).sort();
  const windowFrom = occurredAts[0] ?? now.toISOString();
  const windowTo = occurredAts[occurredAts.length - 1] ?? now.toISOString();

  const id = `bt_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const result: BacktestResult = {
    id,
    ruleId,
    baseVersionId,
    proposedConfig,
    windowFrom,
    windowTo,
    liveAlerts: live.length,
    proposedAlerts: proposed.length,
    added: diff.added,
    removed: diff.removed,
    falsePositivesAvoided: diff.falsePositivesAvoided,
    newlyMissed: diff.newlyMissed,
    createdAt: now.toISOString(),
  };

  await db.query(
    `INSERT INTO backtest_runs (id, rule_id, base_version_id, proposed_config, window_from, window_to, results, created_by, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'officer',$8)`,
    [id, ruleId, baseVersionId, JSON.stringify(proposedConfig), windowFrom, windowTo, JSON.stringify(result), now.toISOString()],
  );

  return result;
}
