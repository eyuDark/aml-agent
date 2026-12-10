// The one path both Circle webhooks and replay push events through, so live == replay.
import type { Db } from '../db/index.js';
import type { DetectPayload, JobQueue } from '../pipeline/queue.js';
import type { IngestEvent, UpsertResult } from './types.js';
import { upsertTransaction } from './upsert.js';

export async function ingest(
  db: Db,
  queue: JobQueue,
  e: IngestEvent,
  opts: { enqueueDetect?: boolean } = {},
): Promise<UpsertResult> {
  const result = await upsertTransaction(db, e);
  // Enqueue whenever this event says the leg is complete, not only when this call is the one that
  // moved it there: the durable queue (jobs table) makes a repeat a no-op, and this lets a
  // redelivered COMPLETE recover a detect that was lost to a crash between enqueue and run.
  if (e.status === 'complete' && opts.enqueueDetect !== false) {
    const payload: DetectPayload = { customerId: e.customerId, asOf: e.occurredAt };
    await queue.enqueue('detect', payload, { key: `detect:${result.transactionId}` });
  }
  return result;
}
