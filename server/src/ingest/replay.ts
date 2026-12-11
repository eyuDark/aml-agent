// Pushes synthetic/historical transactions through the same ingest() path live webhooks use,
// so replay == evaluateAll. See HANDOFF.md M4 for the instant/paced modes.
import type { Db } from '../db/index.js';
import type { JobQueue } from '../pipeline/queue.js';
import type { Transaction } from '../domain/types.js';
import type { IngestEvent } from './types.js';
import { ingest } from './ingest.js';
import { insertTransactions } from '../db/repo.js';

export function toIngestEvent(tx: Transaction): IngestEvent {
  return {
    provider: 'replay',
    transactionId: tx.id,
    paymentKey: tx.paymentKey,
    customerId: tx.customerId,
    direction: tx.direction,
    counterpartyName: tx.counterpartyName,
    counterpartyAddress: tx.counterpartyAddress,
    amountMinor: tx.amountMinor,
    feeMinor: tx.feeMinor,
    currency: tx.currency,
    status: 'complete',
    statusRank: 6,
    occurredAt: tx.occurredAt,
    memo: tx.memo,
  };
}

export interface ReplayOptions {
  mode: 'instant' | 'paced';
  /** paced mode only; default 5/s. */
  ratePerSec?: number;
  onProgress?: (done: number, total: number) => void;
  /** instant mode on an EMPTY transactions table: bulk-insert instead of per-row ingest(). */
  bulk?: boolean;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function replayTransactions(db: Db, queue: JobQueue, txs: Transaction[], opts: ReplayOptions): Promise<void> {
  const sorted = [...txs].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || a.id.localeCompare(b.id));

  if (opts.mode === 'instant') {
    // Ingest the whole history with detection suppressed, then evaluate each touched customer
    // once against their full stored history (one detect == incremental detects: dedupe keys
    // are anchored on transaction IDs, not on when the job ran).
    const lastTxByCustomer = new Map<string, string>();
    if (opts.bulk) {
      // Fresh DB only: multi-row inserts (a few round trips instead of one per transaction) for a
      // remote database. Equivalent to ingest() here — every row is new and already 'complete'.
      for (let i = 0; i < sorted.length; i += 500) await insertTransactions(db, sorted.slice(i, i + 500));
      for (const tx of sorted) lastTxByCustomer.set(tx.customerId, tx.id);
    } else {
      for (const [i, tx] of sorted.entries()) {
        await ingest(db, queue, toIngestEvent(tx), { enqueueDetect: false });
        lastTxByCustomer.set(tx.customerId, tx.id);
        opts.onProgress?.(i + 1, sorted.length);
      }
    }
    for (const [customerId, lastTxId] of lastTxByCustomer) {
      await queue.enqueue('detect', { customerId }, { key: `detect:replay:${customerId}:${lastTxId}` });
    }
    return;
  }

  const ratePerSec = opts.ratePerSec ?? 5;
  const delayMs = 1000 / ratePerSec;
  for (const [i, tx] of sorted.entries()) {
    await ingest(db, queue, toIngestEvent(tx));
    opts.onProgress?.(i + 1, sorted.length);
    if (i < sorted.length - 1) await sleep(delayMs);
  }
}
