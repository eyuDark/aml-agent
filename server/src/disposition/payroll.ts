// Deterministic clearance policy 'payroll@1' (HANDOFF.md M6): a velocity spike explained entirely
// by an ordinary, recurring salary payment auto-clears (if the AI also agrees - decided in
// pipeline/workers/investigate.ts, never here). Pure: no I/O, no clock reads.
import type { Customer, Transaction } from '../domain/types.js';

const AMOUNT_BAND_PCT = 20;
const DAY_BAND = 2;
const MIN_PRIOR_PAYMENTS = 2;
// shortcut: wraps day-of-month on a fixed 31-day cycle (so day 30 vs day 1 reads as 2 days apart,
// per HANDOFF's example) rather than looking up the actual length of each month.
const DAY_CYCLE = 31;

export interface PayrollPolicyAlert {
  ruleId: string;
  /** The transaction IDs the alert's own window covers (alert_transactions). */
  transactionIds: string[];
}

export interface PayrollPolicyInput {
  alerts: PayrollPolicyAlert[];
  customer: Customer;
  /** Full settled history for this customer (any order). */
  history: Transaction[];
  otherOpenAlertCount: number;
  screeningClear: boolean;
  inSuspectedCluster: boolean;
}

export interface PayrollPolicyResult {
  met: boolean;
  version: 'payroll@1';
  reasons: string[];
  evidence: Record<string, number | string | boolean>;
}

function circularDayDistance(a: number, b: number): number {
  const diff = Math.abs(a - b);
  return Math.min(diff, DAY_CYCLE - diff);
}

export function payrollPolicy(input: PayrollPolicyInput): PayrollPolicyResult {
  const { alerts, customer, history, otherOpenAlertCount, screeningClear, inSuspectedCluster } = input;
  const reasons: string[] = [];
  const byId = new Map(history.map((t) => [t.id, t]));

  if (alerts.length === 0 || !alerts.every((a) => a.ruleId === 'velocity_spike')) {
    reasons.push('not every alert in the case is velocity_spike');
  }

  function qualifyingPriorsFor(candidate: Transaction): number {
    const anchorTime = Date.parse(candidate.occurredAt);
    const anchorDay = new Date(candidate.occurredAt).getUTCDate();
    let count = 0;
    for (const t of history) {
      if (t.direction !== 'in' || t.counterpartyName !== customer.employerName || t.id === candidate.id) continue;
      if (Date.parse(t.occurredAt) >= anchorTime) continue; // only payments before the anchor count as "prior"
      const dayDist = circularDayDistance(new Date(t.occurredAt).getUTCDate(), anchorDay);
      const amountDist = Math.abs(t.amountMinor - candidate.amountMinor) / candidate.amountMinor;
      if (dayDist <= DAY_BAND && amountDist <= AMOUNT_BAND_PCT / 100) count++;
    }
    return count;
  }

  // Strict: the case meets payroll@1 only if EVERY alert in it independently has its own
  // qualifying employer payment. One alert with weak evidence (e.g. too little prior history)
  // fails the whole case - a case can never be cleared on another alert's stronger evidence.
  const anchorIds: string[] = [];
  const qualifyingCounts: number[] = [];
  if (!customer.employerName) {
    reasons.push('customer has no known employer');
  } else {
    alerts.forEach((a, i) => {
      const anchor = a.transactionIds
        .map((id) => byId.get(id))
        .find((t): t is Transaction => !!t && t.direction === 'in' && t.counterpartyName === customer.employerName);
      if (!anchor) {
        reasons.push(`alert ${i + 1}: no inbound payment from employer "${customer.employerName}" in its window`);
        return;
      }
      const count = qualifyingPriorsFor(anchor);
      anchorIds.push(anchor.id);
      qualifyingCounts.push(count);
      if (count < MIN_PRIOR_PAYMENTS) {
        reasons.push(`alert ${i + 1}: fewer than ${MIN_PRIOR_PAYMENTS} prior matching employer payments (found ${count})`);
      }
    });
  }

  if (otherOpenAlertCount > 0) reasons.push(`${otherOpenAlertCount} other open alert(s) on this customer`);
  if (!screeningClear) reasons.push('screening is not clear');
  if (inSuspectedCluster) reasons.push('customer is in a suspected network cluster');

  return {
    met: reasons.length === 0,
    version: 'payroll@1',
    reasons,
    evidence: {
      employerName: customer.employerName ?? '',
      anchorTransactionIds: anchorIds.join(','),
      minQualifyingPriorPaymentCount: qualifyingCounts.length > 0 ? Math.min(...qualifyingCounts) : -1,
      otherOpenAlertCount,
      screeningClear,
      inSuspectedCluster,
    },
  };
}
