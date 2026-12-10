// Normalised payment event. Every source (Circle webhook, replay) produces these and feeds them
// through the same ingest() path, so live == replay.
import type { Currency, Direction, TxStatus } from '../domain/types.js';

export interface IngestEvent {
  provider: string; // 'circle' | 'replay'
  /** Used only when the row is first inserted; later events for the same leg keep the stored id. */
  transactionId: string;
  paymentKey: string;
  customerId: string;
  direction: Direction;
  counterpartyName: string;
  counterpartyAddress: string;
  amountMinor: number;
  feeMinor: number;
  currency: Currency;
  status: TxStatus;
  /** Lifecycle rank; an update is applied only if it is higher than the stored rank. */
  statusRank: number;
  occurredAt: string; // ISO-8601
  memo?: string;
}

export interface UpsertResult {
  transactionId: string;
  /** False when the event was a duplicate or older than the stored state. */
  applied: boolean;
  /** True only on the update that moved the row into 'complete'. */
  becameComplete: boolean;
}
