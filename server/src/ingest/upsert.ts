// Idempotent, rank-guarded writes for transactions and webhook deliveries. Race-safe: each is a
// single statement (INSERT ... ON CONFLICT), never a read-then-write.
import type { Db } from '../db/index.js';
import type { IngestEvent, UpsertResult } from './types.js';

/**
 * Inserts or advances one transaction leg. The `WHERE status_rank < EXCLUDED.status_rank` guard
 * means a conflicting row is only touched when the incoming event is later in the lifecycle, so
 * out-of-order and duplicate deliveries are no-ops. Because the guard also gates the RETURNING
 * row, `applied && e.status === 'complete'` exactly means "this statement is the one that moved
 * the row into complete" (fresh insert included): reaching rank 6 (COMPLETE) while applied=true
 * implies the previous rank was lower, so the row could not already have been complete.
 */
export async function upsertTransaction(db: Db, e: IngestEvent): Promise<UpsertResult> {
  const rows = await db.query<{ id: string }>(
    `INSERT INTO transactions
       (id, provider, payment_key, customer_id, direction, counterparty_name, counterparty_address,
        amount_minor, fee_minor, currency, status, status_rank, status_updated_at, occurred_at, memo)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, now(), $13, $14)
     ON CONFLICT (provider, payment_key, customer_id, direction) DO UPDATE SET
       status = EXCLUDED.status,
       status_rank = EXCLUDED.status_rank,
       status_updated_at = now(),
       fee_minor = GREATEST(transactions.fee_minor, EXCLUDED.fee_minor),
       occurred_at = LEAST(transactions.occurred_at, EXCLUDED.occurred_at)
     WHERE transactions.status_rank < EXCLUDED.status_rank
     RETURNING id`,
    [
      e.transactionId, e.provider, e.paymentKey, e.customerId, e.direction, e.counterpartyName,
      e.counterpartyAddress, e.amountMinor, e.feeMinor, e.currency, e.status, e.statusRank,
      e.occurredAt, e.memo ?? null,
    ],
  );
  if (rows.length > 0) {
    return { transactionId: rows[0]!.id, applied: true, becameComplete: e.status === 'complete' };
  }
  // Not applied (duplicate or stale): still report the stored id, for informational purposes only.
  const existing = await db.query<{ id: string }>(
    `SELECT id FROM transactions WHERE provider=$1 AND payment_key=$2 AND customer_id=$3 AND direction=$4`,
    [e.provider, e.paymentKey, e.customerId, e.direction],
  );
  return { transactionId: existing[0]?.id ?? e.transactionId, applied: false, becameComplete: false };
}

export interface DeliveryInput {
  provider: string;
  environment: string;
  deliveryId: string;
  eventType: string;
  paymentKey: string | null;
  signatureValid: boolean;
  payload: unknown;
}

/** Records one webhook delivery. `duplicate: true` means a row for this delivery already existed. */
export async function recordDelivery(
  db: Db,
  d: DeliveryInput,
): Promise<{ id: number; duplicate: boolean }> {
  const rows = await db.query<{ id: number }>(
    `INSERT INTO webhook_events (provider, environment, delivery_id, event_type, payment_key, signature_valid, payload)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (provider, environment, delivery_id) DO NOTHING
     RETURNING id`,
    [d.provider, d.environment, d.deliveryId, d.eventType, d.paymentKey, d.signatureValid, JSON.stringify(d.payload)],
  );
  if (rows.length > 0) return { id: rows[0]!.id, duplicate: false };
  const existing = await db.query<{ id: number }>(
    `SELECT id FROM webhook_events WHERE provider=$1 AND environment=$2 AND delivery_id=$3`,
    [d.provider, d.environment, d.deliveryId],
  );
  return { id: existing[0]!.id, duplicate: true };
}

export async function markDelivery(
  db: Db,
  id: number,
  status: 'processed' | 'ignored' | 'failed',
): Promise<void> {
  await db.query(`UPDATE webhook_events SET processing_status=$2, processed_at=now() WHERE id=$1`, [id, status]);
}
