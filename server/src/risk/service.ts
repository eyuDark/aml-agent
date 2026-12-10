// Loads the state computeComponents needs from the DB, diffs it against the customer's previous
// components (derived from the risk_score_events ledger), and writes only what changed.
import type { Db } from '../db/index.js';
import type { RiskRating, Severity } from '../domain/types.js';
import { normalizeName } from '../screening/match.js';
import { clamp, computeComponents, totalScore, type RiskState } from './score.js';

const WEIGHTS_VERSION = 1;

/** component -> the id (if any) embedded in its name, used as evidence_ref. */
function evidenceRefOf(component: string): string | null {
  const i = component.indexOf(':');
  return i === -1 ? null : component.slice(i + 1);
}

async function previousComponents(db: Db, customerId: string): Promise<Record<string, number>> {
  const rows = await db.query<{ component: string; total: number }>(
    `SELECT component, SUM(delta)::int AS total FROM risk_score_events WHERE customer_id = $1 GROUP BY component`,
    [customerId],
  );
  const out: Record<string, number> = {};
  for (const r of rows) out[r.component] = r.total;
  return out;
}

async function loadState(db: Db, customerId: string, previous: Record<string, number>): Promise<RiskState> {
  const customerRows = await db.query<{ onboarding_risk: RiskRating }>('SELECT onboarding_risk FROM customers WHERE id = $1', [customerId]);
  if (customerRows.length === 0) throw new Error(`recomputeRisk: customer not found: ${customerId}`);

  const unresolvedAlerts = await db.query<{ id: string; severity: Severity }>(
    `SELECT id, severity FROM alerts WHERE customer_id = $1 AND status IN ('open','investigating','escalated')`,
    [customerId],
  );

  const outboundNames = await db.query<{ counterparty_name: string }>(
    `SELECT DISTINCT counterparty_name FROM transactions WHERE customer_id = $1 AND direction = 'out' AND status = 'complete'`,
    [customerId],
  );
  let screeningPendingSubjectId: string | null = null;
  for (const { counterparty_name } of outboundNames) {
    const rows = await db.query<{ id: string; review_status: string }>(
      `SELECT ss.id, sr.review_status FROM screening_subjects ss JOIN screening_results sr ON sr.subject_id = ss.id
       WHERE ss.normalized_name = $1 AND ss.entity_type = 'person' AND ss.country = ''
       ORDER BY sr.run_at DESC LIMIT 1`,
      [normalizeName(counterparty_name)],
    );
    if (rows[0]?.review_status === 'pending_review') {
      screeningPendingSubjectId = rows[0].id;
      break;
    }
  }

  const clusterRows = await db.query<{ cluster_id: string }>(
    `SELECT nc.id AS cluster_id FROM cluster_members cm JOIN network_clusters nc ON nc.id = cm.cluster_id
     WHERE cm.customer_id = $1 AND nc.status IN ('suspected','confirmed') ORDER BY nc.detected_at DESC LIMIT 1`,
    [customerId],
  );
  const clusterMember = clusterRows[0] ? { clusterId: clusterRows[0].cluster_id } : null;

  const sharedRows = await db.query<{ customer_id: string }>(
    `SELECT DISTINCT ci2.customer_id FROM customer_identifiers ci1
     JOIN customer_identifiers ci2 ON ci2.type = ci1.type AND ci2.value_hash = ci1.value_hash AND ci2.customer_id <> ci1.customer_id
     JOIN alerts a ON a.customer_id = ci2.customer_id AND a.status = 'escalated'
     WHERE ci1.customer_id = $1 LIMIT 1`,
    [customerId],
  );
  const sharesIdentifierWithEscalated = sharedRows[0] ? { customerId: sharedRows[0].customer_id } : null;

  const sarApprovedRows = await db.query<{ id: string }>(
    `SELECT DISTINCT c.id FROM cases c JOIN case_alerts ca ON ca.case_id = c.id JOIN alerts a ON a.id = ca.alert_id
     WHERE a.customer_id = $1 AND c.disposition = 'sar_approved'`,
    [customerId],
  );

  const officerClearedRows = await db.query<{ alert_id: string }>(
    `SELECT DISTINCT ae.entity_id AS alert_id FROM audit_events ae JOIN alerts a ON a.id = ae.entity_id
     WHERE ae.entity = 'alert' AND ae.action = 'officer_clear' AND a.customer_id = $1`,
    [customerId],
  );

  return {
    onboardingRisk: customerRows[0]!.onboarding_risk,
    unresolvedAlerts,
    screeningPendingSubjectId,
    clusterMember,
    sharesIdentifierWithEscalated,
    sarApprovedCaseIds: sarApprovedRows.map((r) => r.id),
    officerClearedAlertIds: officerClearedRows.map((r) => r.alert_id),
    officerOverrideDelta: previous['officer_override'],
  };
}

/** Idempotent: if nothing actually changed, writes nothing (not even risk_scores.updated_at). */
export async function recomputeRisk(db: Db, customerId: string, now: Date = new Date()): Promise<void> {
  const previous = await previousComponents(db, customerId);
  const state = await loadState(db, customerId, previous);
  const current = computeComponents(state);

  const changed: Array<{ component: string; delta: number }> = [];
  for (const component of new Set([...Object.keys(previous), ...Object.keys(current)])) {
    const delta = (current[component] ?? 0) - (previous[component] ?? 0);
    if (delta !== 0) changed.push({ component, delta });
  }
  if (changed.length === 0) return;

  await db.transaction(async (tx) => {
    for (const { component, delta } of changed) {
      await tx.query(`INSERT INTO risk_score_events (customer_id, component, delta, evidence_ref) VALUES ($1, $2, $3, $4)`, [
        customerId,
        component,
        delta,
        evidenceRefOf(component),
      ]);
    }
    const score = totalScore(current);
    await tx.query(
      `INSERT INTO risk_scores (customer_id, score, weights_version, updated_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (customer_id) DO UPDATE SET score = EXCLUDED.score, weights_version = EXCLUDED.weights_version, updated_at = EXCLUDED.updated_at`,
      [customerId, score, WEIGHTS_VERSION, now.toISOString()],
    );
  });
}

/**
 * Officer override: adds an 'officer_override' risk_score_events delta sized so the total score
 * reaches `score` right now, and audits it. A later recomputeRisk carries this component forward
 * unchanged (computeComponents reads it back from history), so the override sticks until the
 * officer sets a new one; it does not freeze the score against other components moving afterwards.
 */
export async function setRiskOverride(db: Db, customerId: string, score: number, note: string, now: Date = new Date()): Promise<void> {
  const target = clamp(score);
  const previous = await previousComponents(db, customerId);
  const previousTotal = Object.values(previous).reduce((s, v) => s + v, 0);
  const delta = target - previousTotal;

  await db.transaction(async (tx) => {
    await tx.query(`INSERT INTO risk_score_events (customer_id, component, delta, evidence_ref) VALUES ($1, 'officer_override', $2, NULL)`, [
      customerId,
      delta,
    ]);
    await tx.query(
      `INSERT INTO risk_scores (customer_id, score, weights_version, updated_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (customer_id) DO UPDATE SET score = EXCLUDED.score, weights_version = EXCLUDED.weights_version, updated_at = EXCLUDED.updated_at`,
      [customerId, target, WEIGHTS_VERSION, now.toISOString()],
    );
    await tx.query(`INSERT INTO audit_events (entity, entity_id, actor, action, details) VALUES ('customer', $1, 'officer', 'risk_override', $2)`, [
      customerId,
      JSON.stringify({ score: target, note }),
    ]);
  });
}
