// Builds the exact (and only) context an AI investigator is allowed to see for one case: its
// alerts, a minimal customer profile (no wallet address), the risk trail, 90-day aggregates, the
// alerts' transactions, screening on their counterparties, cluster membership, and prior alerts.
// Kept compact on purpose: this is the token budget for one Gemini call.
import type { Db } from '../db/index.js';
import type { CaseFile } from './types.js';
import { normalizeName } from '../screening/match.js';

const DAY_MS = 86_400_000;

function toIso(v: Date | string): string {
  return v instanceof Date ? v.toISOString() : new Date(v).toISOString();
}

/** Bounds a free-text/externally-supplied field before it reaches the model (token budget; a
 *  webhook-supplied counterparty name/memo isn't otherwise length-limited in storage). */
function cap(s: string, max = 200): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

export async function buildCaseFile(db: Db, caseId: string, now: Date = new Date()): Promise<CaseFile> {
  const caseAlertRows = await db.query<{
    id: string;
    rule_version_id: string;
    severity: string;
    summary: string;
    evidence: Record<string, unknown>;
    created_at: Date;
    customer_id: string;
  }>(
    `SELECT a.id, a.rule_version_id, a.severity, a.summary, a.evidence, a.created_at, a.customer_id
     FROM case_alerts ca JOIN alerts a ON a.id = ca.alert_id
     WHERE ca.case_id = $1 ORDER BY a.created_at`,
    [caseId],
  );
  if (caseAlertRows.length === 0) throw new Error(`buildCaseFile: no alerts found for case ${caseId}`);
  const customerId = caseAlertRows[0]!.customer_id;
  const alertIds = caseAlertRows.map((a) => a.id);

  const alerts = caseAlertRows.map((a) => ({
    id: a.id,
    ruleVersionId: a.rule_version_id,
    severity: a.severity,
    summary: a.summary,
    evidence: a.evidence,
    createdAt: toIso(a.created_at),
  }));

  const customerRows = await db.query<{
    id: string;
    segment: string;
    onboarding_risk: string;
    expected_monthly_volume_minor: number;
    employer_name: string | null;
  }>(
    `SELECT id, segment, onboarding_risk, expected_monthly_volume_minor, employer_name FROM customers WHERE id = $1`,
    [customerId],
  );
  if (customerRows.length === 0) throw new Error(`buildCaseFile: customer not found: ${customerId}`);
  const c = customerRows[0]!;
  const customer = {
    id: c.id,
    segment: c.segment,
    onboardingRisk: c.onboarding_risk,
    expectedMonthlyVolumeMinor: c.expected_monthly_volume_minor,
    employerName: c.employer_name ?? undefined,
  };

  const riskRows = await db.query<{ score: number; weights_version: number; updated_at: Date }>(
    `SELECT score, weights_version, updated_at FROM risk_scores WHERE customer_id = $1`,
    [customerId],
  );
  const riskScore = riskRows[0]
    ? { score: riskRows[0].score, weightsVersion: riskRows[0].weights_version, updatedAt: toIso(riskRows[0].updated_at) }
    : null;

  const riskEventRows = await db.query<{ component: string; delta: number; evidence_ref: string | null; created_at: Date }>(
    `SELECT component, delta, evidence_ref, created_at FROM risk_score_events WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 10`,
    [customerId],
  );
  const riskScoreEvents = riskEventRows.map((r) => ({
    component: r.component,
    delta: r.delta,
    evidenceRef: r.evidence_ref ?? undefined,
    createdAt: toIso(r.created_at),
  }));

  const windowFrom = new Date(now.getTime() - 90 * DAY_MS);
  const totalsRows = await db.query<{ direction: string; count: number; total_minor: number }>(
    `SELECT direction, COUNT(*)::int AS count, COALESCE(SUM(amount_minor), 0)::bigint AS total_minor
     FROM transactions WHERE customer_id = $1 AND status = 'complete' AND occurred_at > $2 AND occurred_at <= $3
     GROUP BY direction`,
    [customerId, windowFrom.toISOString(), now.toISOString()],
  );
  const totals: Record<'in' | 'out', { count: number; totalMinor: number }> = {
    in: { count: 0, totalMinor: 0 },
    out: { count: 0, totalMinor: 0 },
  };
  for (const r of totalsRows) {
    if (r.direction === 'in' || r.direction === 'out') totals[r.direction] = { count: r.count, totalMinor: r.total_minor };
  }

  const topCounterpartyRows = await db.query<{ counterparty_name: string; total_minor: number; count: number }>(
    `SELECT counterparty_name, COALESCE(SUM(amount_minor), 0)::bigint AS total_minor, COUNT(*)::int AS count
     FROM transactions WHERE customer_id = $1 AND status = 'complete' AND occurred_at > $2 AND occurred_at <= $3
     GROUP BY counterparty_name ORDER BY total_minor DESC LIMIT 5`,
    [customerId, windowFrom.toISOString(), now.toISOString()],
  );
  const aggregates90d = {
    windowFrom: windowFrom.toISOString(),
    windowTo: now.toISOString(),
    in: totals.in,
    out: totals.out,
    topCounterparties: topCounterpartyRows.map((r) => ({ name: cap(r.counterparty_name), totalMinor: r.total_minor, count: r.count })),
  };

  const alertPlaceholders = alertIds.map((_, i) => `$${i + 1}`).join(',');
  const txRows = await db.query<{
    id: string;
    direction: string;
    counterparty_name: string;
    amount_minor: number;
    currency: string;
    occurred_at: Date;
    memo: string | null;
  }>(
    `SELECT t.id, t.direction, t.counterparty_name, t.amount_minor, t.currency, t.occurred_at, t.memo
     FROM alert_transactions at JOIN transactions t ON t.id = at.transaction_id
     WHERE at.alert_id IN (${alertPlaceholders}) ORDER BY t.occurred_at, t.id`,
    alertIds,
  );
  const transactions = txRows.map((t) => ({
    id: t.id,
    direction: t.direction,
    counterpartyName: cap(t.counterparty_name),
    amountMinor: t.amount_minor,
    currency: t.currency,
    occurredAt: toIso(t.occurred_at),
    memo: t.memo ? cap(t.memo) : undefined,
  }));

  // Screening is scoped to the counterparties actually in evidence (the alerts' transactions),
  // not the full 90-day history, to keep the case file bounded and its evidenceIds meaningful.
  const counterpartyNames = [...new Set(txRows.map((t) => t.counterparty_name))];
  const screening: { subjectId: string; normalizedName: string; bestScore: number; reviewStatus: string }[] = [];
  for (const name of counterpartyNames) {
    const normalized = normalizeName(name);
    const rows = await db.query<{ id: string; normalized_name: string; best_score: number; review_status: string }>(
      `SELECT ss.id, ss.normalized_name, sr.best_score, sr.review_status
       FROM screening_subjects ss JOIN screening_results sr ON sr.subject_id = ss.id
       WHERE ss.normalized_name = $1 AND ss.entity_type = 'person' AND ss.country = ''
       ORDER BY sr.run_at DESC LIMIT 1`,
      [normalized],
    );
    if (rows[0]) {
      screening.push({ subjectId: rows[0].id, normalizedName: rows[0].normalized_name, bestScore: rows[0].best_score, reviewStatus: rows[0].review_status });
    }
  }

  const clusterRows = await db.query<{
    id: string;
    status: string;
    policy_version: number;
    features: Record<string, unknown>;
    member_count: number;
  }>(
    `SELECT nc.id, nc.status, nc.policy_version, nc.features,
       (SELECT COUNT(*) FROM cluster_members cm2 WHERE cm2.cluster_id = nc.id)::int AS member_count
     FROM cluster_members cm JOIN network_clusters nc ON nc.id = cm.cluster_id
     WHERE cm.customer_id = $1 ORDER BY nc.detected_at DESC LIMIT 1`,
    [customerId],
  );
  const cluster = clusterRows[0]
    ? {
        clusterId: clusterRows[0].id,
        status: clusterRows[0].status,
        policyVersion: clusterRows[0].policy_version,
        memberCount: clusterRows[0].member_count,
        features: clusterRows[0].features,
      }
    : null;

  const priorPlaceholders = alertIds.map((_, i) => `$${i + 2}`).join(',');
  const priorRows = await db.query<{ id: string; rule_version_id: string; status: string; created_at: Date }>(
    `SELECT id, rule_version_id, status, created_at FROM alerts
     WHERE customer_id = $1 AND id NOT IN (${priorPlaceholders})
     ORDER BY created_at DESC LIMIT 10`,
    [customerId, ...alertIds],
  );
  const priorAlerts = priorRows.map((r) => ({
    id: r.id,
    rule: r.rule_version_id.split('@')[0] ?? r.rule_version_id,
    status: r.status,
    createdAt: toIso(r.created_at),
  }));

  const evidenceIds = [...alertIds, ...transactions.map((t) => t.id), customerId, ...screening.map((s) => s.subjectId)];

  return {
    caseId,
    customerId,
    evidenceIds,
    notes: ['Amounts are integer minor units per currency; USDC = 1,000,000 minor units (6 decimals).'],
    alerts,
    customer,
    riskScore,
    riskScoreEvents,
    aggregates90d,
    transactions,
    screening,
    cluster,
    priorAlerts,
  };
}
