// HTTP contract shared by the Express API and the web UI (web imports these types).
// Types only: no runtime code, so the web bundle pulls nothing from the server.
// Money is integer minor units + currency (USDC = 6 decimals). Timestamps are ISO-8601 strings.

export type AlertStatus = 'open' | 'investigating' | 'cleared' | 'escalated' | 'closed';
export type Severity = 'low' | 'medium' | 'high';
export type Disposition = 'pending' | 'human_review' | 'auto_cleared' | 'cleared' | 'escalated' | 'sar_approved' | 'sar_rejected';

/** GET /api/alerts?status=open,investigating,escalated&rule=&severity= — sorted by priority desc, then sla_due_at asc. */
export interface AlertListItem {
  id: string;
  customerId: string;
  customerName: string;
  ruleId: string;
  ruleVersionId: string;
  severity: Severity;
  status: AlertStatus;
  summary: string;
  createdAt: string;
  slaDueAt: string;
  caseId: string | null;
  disposition: Disposition | null;
  /** Customer risk score 0–100 (null until risk scoring exists). */
  riskScore: number | null;
  /** riskScore (or 50 if null) × severity weight (high 3, medium 2, low 1). */
  priority: number;
}

export interface TransactionView {
  id: string;
  direction: 'in' | 'out';
  counterpartyName: string;
  amountMinor: number;
  currency: string;
  occurredAt: string;
  memo: string | null;
}

export interface Factor {
  factor: string;
  evidenceIds: string[];
}

export interface AiAnalysisView {
  id: string;
  model: string;
  promptVersion: number;
  narrative: string;
  riskFactors: Factor[];
  mitigatingFactors: Factor[];
  recommendation: 'clear' | 'escalate' | 'needs_info';
  confidenceNote: string;
  validated: boolean;
  createdAt: string;
}

export interface ScreeningView {
  subjectId: string;
  name: string;
  provider: string;
  bestScore: number;
  reviewStatus: 'clear' | 'pending_review' | 'confirmed_match' | 'dismissed';
  candidates: { listedName: string; listId: string; score: number; program?: string }[];
}

export interface AuditEventView {
  id: number;
  entity: string;
  entityId: string;
  actor: string;
  action: string;
  evidenceRef: string | null;
  details: unknown;
  createdAt: string;
}

/** GET /api/alerts/:id */
export interface AlertDetail {
  alert: AlertListItem & { evidence: Record<string, unknown>; clusterId: string | null };
  customer: { id: string; name: string; segment: string; onboardingRisk: Severity; employerName: string | null };
  case: {
    id: string;
    disposition: Disposition;
    clearancePolicyVersion: number | null;
    sarDraft: string | null;
    decidedBy: string | null;
    decidedAt: string | null;
    alerts: AlertListItem[];
  } | null;
  transactions: TransactionView[];
  analysis: AiAnalysisView | null;
  screening: ScreeningView[];
  /** Audit events for the alert, its case and its customer, oldest first. */
  timeline: AuditEventView[];
}

/** POST /api/alerts/:id/decision — note is mandatory (min 5 chars). Officer actions only; audited. */
export interface DecisionRequest {
  action: 'clear' | 'escalate' | 'reopen';
  note: string;
}

/** PATCH /api/cases/:id/sar — edit the draft and/or approve/reject it. note mandatory for approve/reject. */
export interface SarUpdateRequest {
  sarDraft?: string;
  action?: 'approve' | 'reject';
  note?: string;
}

/** GET /api/pipeline/health */
export interface PipelineHealth {
  queues: { queue: string; queued: number; running: number; succeeded: number; deadLettered: number }[];
  deadLettered: { queue: string; jobKey: string; attempts: number; lastError: string | null; updatedAt: string }[];
  webhooks: { received: number; processed: number; ignored: number; failed: number };
}

/** POST /api/pipeline/retry { queue, jobKey } — re-enqueue a dead-lettered job. */
export interface RetryRequest {
  queue: string;
  jobKey: string;
}

export interface ApiError {
  error: string;
}

// ---- M9: risk score + network ----------------------------------------------------------

/** GET /api/customers/:id/risk */
export interface RiskView {
  customerId: string;
  score: number;
  weightsVersion: number;
  updatedAt: string;
  /** Newest first, limit 50. delta is signed; evidenceRef points at the alert/cluster/case that caused it. */
  events: { component: string; delta: number; evidenceRef: string | null; createdAt: string }[];
}

/** POST /api/customers/:id/risk/override — officer sets the score; note mandatory (≥5 chars); audited. */
export interface RiskOverrideRequest {
  score: number;
  note: string;
}

/** GET /api/clusters/:id — graph for the case view. */
export interface ClusterView {
  id: string;
  status: 'suspected' | 'confirmed' | 'dismissed';
  policyVersion: number;
  detectedAt: string;
  features: Record<string, number | string | boolean>;
  nodes: { id: string; label: string; kind: 'customer' | 'counterparty'; riskScore: number | null }[];
  /** kind 'identifier': shared device/phone between customers (label = type); 'payment': summed amount in the window. */
  edges: { source: string; target: string; kind: 'identifier' | 'payment'; label: string; amountMinor?: number }[];
}

/** POST /api/clusters/:id/decision — note mandatory (≥5 chars); audited. dismiss stops re-alerting until behaviour changes. */
export interface ClusterDecisionRequest {
  action: 'confirm' | 'dismiss';
  note: string;
}

// ---- M10: rule performance + backtesting ------------------------------------------------

/** GET /api/rules — one row per rule in the engine, with its active version and history. */
export interface RuleView {
  ruleId: 'structuring' | 'velocity_spike' | 'rapid_pass_through';
  active: { id: string; version: number; config: Record<string, number>; approvedBy: string; approvedAt: string };
  history: { id: string; version: number; approvedBy: string; approvedAt: string; active: boolean }[];
}

/** GET /api/rules/performance — per rule version. Rates are 0..1 of `alerts`. */
export interface RulePerformance {
  ruleVersionId: string;
  ruleId: string;
  alerts: number;
  open: number;
  escalated: number;
  autoCleared: number;
  officerCleared: number;
  /** Alerts on customers in a planted suspicious scenario ÷ all alerts (synthetic labels); null if no labelled data. */
  labelledPrecision: number | null;
}

/** POST /api/rules/:ruleId/backtests — body: proposed config (validated with the rule's schema). */
export interface BacktestRequest {
  config: Record<string, number>;
}

export interface BacktestResult {
  id: string;
  ruleId: string;
  baseVersionId: string;
  proposedConfig: Record<string, number>;
  windowFrom: string;
  windowTo: string;
  liveAlerts: number;
  proposedAlerts: number;
  /** Version-agnostic keys `rule:customer:anchorTx`. */
  added: { key: string; customerId: string }[];
  removed: { key: string; customerId: string; benign: boolean }[];
  /** Removed alerts on customers with no planted suspicious scenario. */
  falsePositivesAvoided: number;
  /** Planted scenarios expecting this rule that no longer fire for a customer. */
  newlyMissed: { scenario: string; customerId: string }[];
  createdAt: string;
}

/** POST /api/rules/:ruleId/versions — approve a backtest into a new active version. Note ≥5 chars; audited. */
export interface ApproveVersionRequest {
  backtestId: string;
  note: string;
}
