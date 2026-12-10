// Hourly housekeeping: flags SLA breaches, retries dead-lettered jobs (capped so poison jobs
// stop retrying forever), and reconciles any completed transaction that somehow never got a
// detect job (HANDOFF.md §1: failures must never silently leave an alert undetected).
import type { Db } from '../db/index.js';
import type { JobQueue, QueueName } from '../pipeline/queue.js';

const MAX_DEAD_LETTER_RETRY_ATTEMPTS = 15;
const RECONCILE_WINDOW_DAYS = 7;
const RECONCILE_LIMIT = 500;

export interface SweepCounts {
  slaBreached: number;
  deadLetterReenqueued: number;
  detectReconciled: number;
}

export async function runSweep(db: Db, queue: JobQueue, now: Date): Promise<SweepCounts> {
  const breachRows = await db.query<{ id: string }>(
    `SELECT a.id FROM alerts a
     WHERE a.status IN ('open','investigating','escalated')
       AND a.sla_due_at < $1
       AND NOT EXISTS (SELECT 1 FROM audit_events e WHERE e.entity = 'alert' AND e.entity_id = a.id AND e.action = 'sla_breached')
     LIMIT $2`,
    [now.toISOString(), RECONCILE_LIMIT], // bounded per tick; the next hourly sweep takes the rest
  );
  for (const row of breachRows) {
    await db.query(
      `INSERT INTO audit_events (entity, entity_id, actor, action, details) VALUES ('alert', $1, 'agent', 'sla_breached', '{}')`,
      [row.id],
    );
  }

  const deadRows = await db.query<{ queue: QueueName; job_key: string; payload: unknown }>(
    `SELECT queue, job_key, payload FROM jobs WHERE status = 'dead_lettered' AND attempts < $1 LIMIT $2`,
    [MAX_DEAD_LETTER_RETRY_ATTEMPTS, RECONCILE_LIMIT],
  );
  for (const row of deadRows) {
    await queue.enqueue(row.queue, row.payload, { key: row.job_key });
  }

  const windowStart = new Date(now.getTime() - RECONCILE_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  const missingDetect = await db.query<{ id: string; customer_id: string; occurred_at: Date | string }>(
    `SELECT t.id, t.customer_id, t.occurred_at
     FROM transactions t
     WHERE t.status = 'complete'
       AND t.occurred_at >= $1
       AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.queue = 'detect' AND j.job_key = 'detect:' || t.id)
       AND NOT EXISTS (
         SELECT 1 FROM jobs j2
         WHERE j2.queue = 'detect' AND j2.payload->>'customerId' = t.customer_id AND j2.updated_at > t.occurred_at
       )
     ORDER BY t.occurred_at
     LIMIT $2`,
    [windowStart.toISOString(), RECONCILE_LIMIT],
  );
  for (const row of missingDetect) {
    const occurredAt = row.occurred_at instanceof Date ? row.occurred_at.toISOString() : new Date(row.occurred_at).toISOString();
    await queue.enqueue('detect', { customerId: row.customer_id, asOf: occurredAt }, { key: `detect:${row.id}` });
  }

  return {
    slaBreached: breachRows.length,
    deadLetterReenqueued: deadRows.length,
    detectReconciled: missingDetect.length,
  };
}
