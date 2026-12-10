// Groups one or more related alerts of the same customer into a single case so they get one
// disposition decision (e.g. structuring's 2-3 alerts -> 1 case). See pipeline/workers/investigate.ts.
import { createHash } from 'node:crypto';
import type { Db } from '../db/index.js';

export interface AssignCaseResult {
  caseId: string;
  alertIds: string[];
  /** True if the case already has a non-'pending' disposition: nothing left for this call to do. */
  alreadyDecided: boolean;
}

function makeCaseId(alertId: string): string {
  return `case_${createHash('sha256').update(alertId).digest('hex').slice(0, 16)}`;
}

export async function assignCase(db: Db, alertId: string, now: Date = new Date()): Promise<AssignCaseResult> {
  return db.transaction(async (tx) => {
    const alertRows = await tx.query<{ customer_id: string; cluster_id: string | null }>(
      'SELECT customer_id, cluster_id FROM alerts WHERE id = $1',
      [alertId],
    );
    const alert = alertRows[0];
    if (!alert) throw new Error(`assignCase: alert not found: ${alertId}`);

    // Serializes concurrent assignCase calls for the same customer, or (for a mule_network alert)
    // the same cluster, e.g. sibling members' investigate jobs racing to open the ring's one case.
    // Held for the transaction; released on commit/rollback. Verified supported on PGlite.
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [alert.cluster_id ?? alert.customer_id]);

    // Re-read after the lock: a concurrent caller may have just claimed this alert into its case.
    const existing = await tx.query<{ case_id: string }>('SELECT case_id FROM case_alerts WHERE alert_id = $1', [alertId]);
    if (existing.length > 0) {
      const existingCaseId = existing[0]!.case_id;
      const caseRow = (await tx.query<{ disposition: string }>('SELECT disposition FROM cases WHERE id = $1', [existingCaseId]))[0]!;
      const alertIds = (
        await tx.query<{ alert_id: string }>('SELECT alert_id FROM case_alerts WHERE case_id = $1', [existingCaseId])
      ).map((r) => r.alert_id);
      return { caseId: existingCaseId, alertIds, alreadyDecided: caseRow.disposition !== 'pending' };
    }

    // Group on the activity the alert is actually about (its transactions' latest occurred_at),
    // not on when the alert row was inserted: an instant replay inserts every alert for a customer
    // within the same instant regardless of how far apart the underlying activity really was.
    const anchorTimeRows = await tx.query<{ t: Date | string | null }>(
      `SELECT MAX(tr.occurred_at) AS t FROM alert_transactions att JOIN transactions tr ON tr.id = att.transaction_id WHERE att.alert_id = $1`,
      [alertId],
    );
    const anchorTime = anchorTimeRows[0]?.t ? new Date(anchorTimeRows[0].t) : now;

    const id = makeCaseId(alertId);
    await tx.query(`INSERT INTO cases (id, disposition, created_at) VALUES ($1, 'pending', $2)`, [id, now.toISOString()]);

    const windowStart = new Date(anchorTime.getTime() - 72 * 3_600_000).toISOString();
    const windowEnd = new Date(anchorTime.getTime() + 72 * 3_600_000).toISOString();
    // A mule_network alert groups by its cluster instead: every open, uncased alert on any member
    // of the ring belongs in the same case, regardless of customer or timing.
    const siblings = alert.cluster_id
      ? await tx.query<{ id: string }>(
          `SELECT a.id FROM alerts a
           LEFT JOIN case_alerts ca ON ca.alert_id = a.id
           WHERE a.cluster_id = $1 AND a.status = 'open' AND ca.alert_id IS NULL`,
          [alert.cluster_id],
        )
      : await tx.query<{ id: string }>(
          `SELECT a.id FROM alerts a
           LEFT JOIN case_alerts ca ON ca.alert_id = a.id
           WHERE a.customer_id = $1 AND a.status = 'open' AND ca.alert_id IS NULL
             AND (SELECT MAX(tr.occurred_at) FROM alert_transactions att JOIN transactions tr ON tr.id = att.transaction_id WHERE att.alert_id = a.id)
                 BETWEEN $2 AND $3`,
          [alert.customer_id, windowStart, windowEnd],
        );
    // ON CONFLICT (alert_id): the unique index (003 migration) means an alert already claimed by
    // another case (a race the advisory lock should already rule out, but belt-and-braces) is
    // silently skipped rather than double-claimed; alertIds reflects only what this call actually got.
    const alertIds: string[] = [];
    for (const row of siblings) {
      const inserted = await tx.query<{ alert_id: string }>(
        'INSERT INTO case_alerts (case_id, alert_id) VALUES ($1, $2) ON CONFLICT (alert_id) DO NOTHING RETURNING alert_id',
        [id, row.id],
      );
      if (inserted.length > 0) alertIds.push(row.id);
    }
    await tx.query(
      `INSERT INTO audit_events (entity, entity_id, actor, action, details) VALUES ('case', $1, 'agent', 'case_opened', $2)`,
      [id, JSON.stringify({ alertIds })],
    );
    return { caseId: id, alertIds, alreadyDecided: false };
  });
}
