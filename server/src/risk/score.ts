// Risk score components, weights v1. PURE: no I/O, no clock reads. src/risk/service.ts loads the
// state this needs from the DB and turns the output into risk_score_events/risk_scores rows.
import type { RiskRating, Severity } from '../domain/types.js';

const ONBOARDING_WEIGHT: Record<RiskRating, number> = { low: 10, medium: 25, high: 40 };
const UNRESOLVED_ALERT_WEIGHT: Record<Severity, number> = { high: 25, medium: 15, low: 5 };
const SCREENING_PENDING_WEIGHT = 30;
const CLUSTER_MEMBER_WEIGHT = 25;
const SHARED_IDENTIFIER_ESCALATED_WEIGHT = 10;
const SAR_APPROVED_WEIGHT = 20;
const OFFICER_CLEAR_WEIGHT = -5;

export interface RiskState {
  onboardingRisk: RiskRating;
  /** Alerts with status open/investigating/escalated. */
  unresolvedAlerts: Array<{ id: string; severity: Severity }>;
  /** A counterparty of this customer currently sits at 'pending_review'; the id is just evidence. */
  screeningPendingSubjectId: string | null;
  /** This customer is a member of a suspected/confirmed network_clusters row. */
  clusterMember: { clusterId: string } | null;
  /** Shares a device/phone/address identifier with a customer who has an 'escalated' alert. */
  sharesIdentifierWithEscalated: { customerId: string } | null;
  /** Cases (via this customer's alerts) with disposition 'sar_approved'. */
  sarApprovedCaseIds: string[];
  /** Alerts of this customer cleared by an officer (audit_events action 'officer_clear'). */
  officerClearedAlertIds: string[];
  /** Current accumulated 'officer_override' component from risk_score_events, if any was ever set. */
  officerOverrideDelta: number | undefined;
}

export function clamp(score: number): number {
  return Math.max(0, Math.min(100, Math.round(score)));
}

/** Returns one named component per contributing fact, so the caller can diff against history and
 *  write only what changed. Component names double as their own evidence key where there's a
 *  natural driving id (e.g. `alert:<id>`); `onboarding` and `officer_override` have none. */
export function computeComponents(state: RiskState): Record<string, number> {
  const out: Record<string, number> = {};

  out['onboarding'] = ONBOARDING_WEIGHT[state.onboardingRisk];

  for (const a of state.unresolvedAlerts) {
    out[`alert:${a.id}`] = UNRESOLVED_ALERT_WEIGHT[a.severity];
  }

  if (state.screeningPendingSubjectId) {
    out[`screening:${state.screeningPendingSubjectId}`] = SCREENING_PENDING_WEIGHT;
  }

  if (state.clusterMember) {
    out[`cluster:${state.clusterMember.clusterId}`] = CLUSTER_MEMBER_WEIGHT;
  }

  if (state.sharesIdentifierWithEscalated) {
    out[`shared_identifier:${state.sharesIdentifierWithEscalated.customerId}`] = SHARED_IDENTIFIER_ESCALATED_WEIGHT;
  }

  for (const caseId of state.sarApprovedCaseIds) {
    out[`sar_approved:${caseId}`] = SAR_APPROVED_WEIGHT;
  }

  for (const alertId of state.officerClearedAlertIds) {
    out[`officer_clear:${alertId}`] = OFFICER_CLEAR_WEIGHT;
  }

  if (state.officerOverrideDelta !== undefined) {
    out['officer_override'] = state.officerOverrideDelta;
  }

  return out;
}

export function totalScore(components: Record<string, number>): number {
  return clamp(Object.values(components).reduce((s, v) => s + v, 0));
}
