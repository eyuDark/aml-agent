// Core domain types shared by rules, ingestion, network, risk and investigation.
// Money is always an integer number of minor units (USDC: 6 decimals).

export type Direction = 'in' | 'out';
export type Currency = 'USDC' | 'ETB';
export type TxStatus = 'pending' | 'complete' | 'failed';
export type Segment = 'salaried' | 'merchant' | 'student' | 'freelancer';
export type RiskRating = 'low' | 'medium' | 'high';

export interface Customer {
  id: string;
  name: string;
  segment: Segment;
  walletAddress: string;
  onboardingRisk: RiskRating;
  expectedMonthlyVolumeMinor: number;
  /** Known employer for salaried customers; used by the payroll clearance policy. */
  employerName?: string;
  createdAt: string;
}

export type IdentifierType = 'device' | 'phone' | 'address';

export interface CustomerIdentifier {
  customerId: string;
  type: IdentifierType;
  /** Hash of the identifier value; raw phones/devices are never stored. */
  valueHash: string;
}

export interface Transaction {
  id: string;
  provider: string;
  /** Stable key for one payment across events (Circle: txHash). */
  paymentKey: string;
  customerId: string;
  direction: Direction;
  counterpartyName: string;
  counterpartyAddress: string;
  amountMinor: number;
  feeMinor: number;
  currency: Currency;
  status: TxStatus;
  occurredAt: string; // ISO-8601
  /** Free-text memo/category from the source, e.g. "salary", "rent". */
  memo?: string;
}

export type RuleId = 'structuring' | 'velocity_spike' | 'rapid_pass_through' | 'potential_sanctions_match' | 'mule_network';
export type Severity = 'low' | 'medium' | 'high';

/** What a rule returns. The alert service turns candidates into persisted alerts. */
export interface AlertCandidate {
  ruleId: RuleId;
  ruleVersion: number;
  customerId: string;
  severity: Severity;
  /** Deterministic key so re-running a rule never duplicates an alert. */
  dedupeKey: string;
  /** Set when this alert is a mule_network candidate tying a customer to a detected ring. */
  clusterId?: string;
  transactionIds: string[];
  summary: string;
  /** Rule-specific numbers that justify the alert; shown in the case view and given to the AI. */
  evidence: Record<string, number | string | boolean>;
}

export const MINOR_UNITS: Record<Currency, number> = { USDC: 1_000_000, ETB: 100 };

export function toMinor(amount: number, currency: Currency): number {
  const v = Math.round(amount * MINOR_UNITS[currency]);
  if (!Number.isSafeInteger(v)) throw new Error(`Amount out of safe range: ${amount} ${currency}`);
  return v;
}

export function fromMinor(minor: number, currency: Currency): number {
  return minor / MINOR_UNITS[currency];
}

export function formatMoney(minor: number, currency: Currency): string {
  return `${fromMinor(minor, currency).toLocaleString('en-US', { maximumFractionDigits: 2 })} ${currency}`;
}
