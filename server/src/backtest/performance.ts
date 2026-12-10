// Per-rule-version performance, grouped from the alerts table plus the synthetic ground truth.
import type { Db } from '../db/index.js';
import type { RulePerformance } from '../api/contract.js';
import { generateDataset } from '../synthetic/generate.js';
import { suspiciousCustomerIds } from './backtest.js';

const ENGINE_RULES = new Set(['structuring', 'velocity_spike', 'rapid_pass_through']);

interface Row {
  id: string;
  rule_version_id: string;
  status: string;
  customer_id: string;
  disposition: string | null;
}

export async function rulePerformance(db: Db): Promise<RulePerformance[]> {
  const rows = await db.query<Row>(
    `SELECT a.id, a.rule_version_id, a.status, a.customer_id, cs.disposition
     FROM alerts a
     LEFT JOIN case_alerts ca ON ca.alert_id = a.id
     LEFT JOIN cases cs ON cs.id = ca.case_id`,
  );
  const officerClearRows = await db.query<{ entity_id: string }>(
    `SELECT DISTINCT entity_id FROM audit_events WHERE entity = 'alert' AND action = 'officer_clear'`,
  );
  const officerCleared = new Set(officerClearRows.map((r) => r.entity_id));
  const suspicious = suspiciousCustomerIds(generateDataset().labels);

  const byVersion = new Map<string, Row[]>();
  for (const row of rows) {
    const ruleId = row.rule_version_id.split('@')[0]!;
    if (!ENGINE_RULES.has(ruleId)) continue;
    const list = byVersion.get(row.rule_version_id) ?? [];
    list.push(row);
    byVersion.set(row.rule_version_id, list);
  }

  const out: RulePerformance[] = [];
  for (const [ruleVersionId, group] of byVersion) {
    const alerts = group.length;
    const labelledAlerts = group.filter((r) => suspicious.has(r.customer_id)).length;
    out.push({
      ruleVersionId,
      ruleId: ruleVersionId.split('@')[0]!,
      alerts,
      open: group.filter((r) => r.status === 'open' || r.status === 'investigating').length,
      escalated: group.filter((r) => r.status === 'escalated').length,
      autoCleared: group.filter((r) => r.disposition === 'auto_cleared').length,
      officerCleared: group.filter((r) => officerCleared.has(r.id)).length,
      labelledPrecision: alerts > 0 ? labelledAlerts / alerts : null,
    });
  }
  return out;
}
