// Turns a rule's AlertCandidate into a persisted alert: create-or-attach on dedupe_key, audited,
// and enqueues investigation on (and only on) creation. AI/humans act on alerts from here on;
// this is the only writer of the alerts/alert_transactions/audit_events rows for rule output.
import { createHash } from 'node:crypto';
import type { Db } from '../db/index.js';
import type { JobQueue } from '../pipeline/queue.js';
import type { AlertCandidate, Severity } from '../domain/types.js';

const SLA_HOURS: Record<Severity, number> = { high: 24, medium: 48, low: 72 };
const HOUR_MS = 3_600_000;

function alertId(dedupeKey: string): string {
  return `alt_${createHash('sha256').update(dedupeKey).digest('hex').slice(0, 16)}`;
}

export interface UpsertAlertResult {
  alertId: string;
  created: boolean;
  /** Transaction IDs newly attached to the alert by this call (all of them, if just created). */
  attached: string[];
}

export async function upsertAlert(
  db: Db,
  queue: JobQueue,
  c: AlertCandidate,
  now: Date = new Date(),
): Promise<UpsertAlertResult> {
  const id = alertId(c.dedupeKey);
  const ruleVersionId = `${c.ruleId}@${c.ruleVersion}`;
  const slaDueAt = new Date(now.getTime() + SLA_HOURS[c.severity] * HOUR_MS);

  const result = await db.transaction(async (tx) => {
    const inserted = await tx.query<{ id: string }>(
      `INSERT INTO alerts (id, dedupe_key, customer_id, cluster_id, rule_version_id, severity, status, summary, evidence, sla_due_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'open', $7, $8, $9)
       ON CONFLICT (dedupe_key) DO NOTHING
       RETURNING id`,
      [id, c.dedupeKey, c.customerId, c.clusterId ?? null, ruleVersionId, c.severity, c.summary, JSON.stringify(c.evidence), slaDueAt.toISOString()],
    );
    const created = inserted.length > 0;
    const finalAlertId = created
      ? inserted[0]!.id
      : (await tx.query<{ id: string }>('SELECT id FROM alerts WHERE dedupe_key = $1', [c.dedupeKey]))[0]!.id;

    const attached: string[] = [];
    for (const transactionId of c.transactionIds) {
      const row = await tx.query<{ transaction_id: string }>(
        `INSERT INTO alert_transactions (alert_id, transaction_id) VALUES ($1, $2)
         ON CONFLICT DO NOTHING RETURNING transaction_id`,
        [finalAlertId, transactionId],
      );
      if (row.length > 0) attached.push(transactionId);
    }

    if (created) {
      await tx.query(
        `INSERT INTO audit_events (entity, entity_id, actor, action, evidence_ref, details)
         VALUES ('alert', $1, 'agent', 'alert_created', $2, $3)`,
        [finalAlertId, ruleVersionId, JSON.stringify({ ruleVersionId, dedupeKey: c.dedupeKey, transactionIds: c.transactionIds, evidence: c.evidence })],
      );
    } else if (attached.length > 0) {
      await tx.query(
        `INSERT INTO audit_events (entity, entity_id, actor, action, evidence_ref, details)
         VALUES ('alert', $1, 'agent', 'alert_transactions_attached', $2, $3)`,
        [finalAlertId, ruleVersionId, JSON.stringify({ ruleVersionId, dedupeKey: c.dedupeKey, transactionIds: attached, evidence: c.evidence })],
      );
    }

    return { alertId: finalAlertId, created, attached };
  });

  if (result.created) {
    await queue.enqueue('investigate', { alertId: result.alertId }, { key: `investigate:${result.alertId}` });
  }
  if (result.created || result.attached.length > 0) {
    await queue.enqueue('score', { customerId: c.customerId }, { key: `score:${c.customerId}:${Date.now()}` });
  }
  return result;
}
