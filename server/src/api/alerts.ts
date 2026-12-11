// Officer-facing alert/case endpoints. Unauthenticated by design (single officer; see README).
import { Router } from 'express';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import type { JobQueue, QueueName } from '../pipeline/queue.js';
import type {
  AlertDetail,
  AlertListItem,
  AlertStatus,
  ApiError,
  AuditEventView,
  Disposition,
  ScreeningView,
  Severity,
  TransactionView,
} from './contract.js';
import { normalizeName } from '../screening/match.js';

function toIso(v: Date | string): string {
  return v instanceof Date ? v.toISOString() : new Date(v).toISOString();
}

const SEVERITY_WEIGHT: Record<Severity, number> = { high: 3, medium: 2, low: 1 };

interface AlertRow {
  id: string;
  customer_id: string;
  customer_name: string;
  rule_version_id: string;
  severity: Severity;
  status: AlertStatus;
  summary: string;
  created_at: Date | string;
  sla_due_at: Date | string;
  evidence: Record<string, unknown>;
  cluster_id: string | null;
  case_id: string | null;
  disposition: Disposition | null;
  risk_score: number | null;
}

// Shared shape for the list endpoint and the two case.alerts/detail lookups: one query, three
// different WHERE clauses. risk_scores has no rows yet (M9), so riskScore is always null for now.
const ALERT_SELECT = `
  SELECT a.id, a.customer_id, c.name AS customer_name, a.rule_version_id, a.severity, a.status,
         a.summary, a.created_at, a.sla_due_at, a.evidence, a.cluster_id,
         ca.case_id, cs.disposition, rs.score AS risk_score
  FROM alerts a
  JOIN customers c ON c.id = a.customer_id
  LEFT JOIN case_alerts ca ON ca.alert_id = a.id
  LEFT JOIN cases cs ON cs.id = ca.case_id
  LEFT JOIN risk_scores rs ON rs.customer_id = a.customer_id
`;

function toListItem(row: AlertRow): AlertListItem {
  const ruleId = row.rule_version_id.split('@')[0]!;
  const weight = SEVERITY_WEIGHT[row.severity] ?? 1;
  const priority = (row.risk_score ?? 50) * weight;
  return {
    id: row.id,
    customerId: row.customer_id,
    customerName: row.customer_name,
    ruleId,
    ruleVersionId: row.rule_version_id,
    severity: row.severity,
    status: row.status,
    summary: row.summary,
    createdAt: toIso(row.created_at),
    slaDueAt: toIso(row.sla_due_at),
    caseId: row.case_id,
    disposition: row.disposition,
    riskScore: row.risk_score,
    priority,
  };
}

function byPriority(a: AlertListItem, b: AlertListItem): number {
  return b.priority - a.priority || Date.parse(a.slaDueAt) - Date.parse(b.slaDueAt);
}

const DecisionRequestSchema = z.object({
  action: z.enum(['clear', 'escalate', 'reopen']),
  note: z.string().min(5),
});

const SarUpdateRequestSchema = z
  .object({
    sarDraft: z.string().optional(),
    action: z.enum(['approve', 'reject']).optional(),
    note: z.string().min(5).optional(),
  })
  .refine((v) => !v.action || (v.note !== undefined && v.note.length >= 5), {
    message: 'note (min 5 chars) is required when approving or rejecting',
    path: ['note'],
  });

function badRequest(res: import('express').Response, err: z.ZodError): void {
  res.status(400).json({ error: err.issues[0]?.message ?? 'invalid request body' } satisfies ApiError);
}

export function createAlertsRouter(db: Db, queue: JobQueue): Router {
  const router = Router();

  router.get('/api/alerts', async (req, res) => {
    const statusCsv = typeof req.query.status === 'string' ? req.query.status : 'open,investigating,escalated';
    const statuses = statusCsv.split(',').map((s) => s.trim()).filter(Boolean);
    const rule = typeof req.query.rule === 'string' ? req.query.rule : undefined;
    const severity = typeof req.query.severity === 'string' ? req.query.severity : undefined;

    const params: unknown[] = [];
    const statusPlaceholders = statuses.map((s) => {
      params.push(s);
      return `$${params.length}`;
    });
    let where = statuses.length > 0 ? `WHERE a.status IN (${statusPlaceholders.join(',')})` : 'WHERE true';
    if (rule) {
      params.push(`${rule}@%`);
      where += ` AND a.rule_version_id LIKE $${params.length}`;
    }
    if (severity) {
      params.push(severity);
      where += ` AND a.severity = $${params.length}`;
    }

    const rows = await db.query<AlertRow>(`${ALERT_SELECT} ${where}`, params);
    res.json(rows.map(toListItem).sort(byPriority));
  });

  router.get('/api/alerts/:id', async (req, res) => {
    const alertId = req.params.id!;
    const rows = await db.query<AlertRow>(`${ALERT_SELECT} WHERE a.id = $1`, [alertId]);
    const row = rows[0];
    if (!row) return res.status(404).json({ error: 'alert not found' } satisfies ApiError);

    const customerRows = await db.query<{ id: string; name: string; segment: string; onboarding_risk: Severity; employer_name: string | null }>(
      'SELECT id, name, segment, onboarding_risk, employer_name FROM customers WHERE id = $1',
      [row.customer_id],
    );
    const customer = customerRows[0]!;

    let caseDetail: AlertDetail['case'] = null;
    if (row.case_id) {
      const caseRows = await db.query<{
        id: string;
        disposition: Disposition;
        clearance_policy_version: number | null;
        sar_draft: string | null;
        decided_by: string | null;
        decided_at: Date | string | null;
      }>('SELECT id, disposition, clearance_policy_version, sar_draft, decided_by, decided_at FROM cases WHERE id = $1', [row.case_id]);
      const caseRow = caseRows[0]!;
      const caseAlertRows = await db.query<AlertRow>(`${ALERT_SELECT} WHERE ca.case_id = $1`, [row.case_id]);
      caseDetail = {
        id: caseRow.id,
        disposition: caseRow.disposition,
        clearancePolicyVersion: caseRow.clearance_policy_version,
        sarDraft: caseRow.sar_draft,
        decidedBy: caseRow.decided_by,
        decidedAt: caseRow.decided_at ? toIso(caseRow.decided_at) : null,
        alerts: caseAlertRows.map(toListItem).sort(byPriority),
      };
    }

    const txRows = await db.query<{
      id: string;
      direction: 'in' | 'out';
      counterparty_name: string;
      amount_minor: number;
      currency: string;
      occurred_at: Date | string;
      memo: string | null;
    }>(
      `SELECT t.id, t.direction, t.counterparty_name, t.amount_minor, t.currency, t.occurred_at, t.memo
       FROM alert_transactions att JOIN transactions t ON t.id = att.transaction_id
       WHERE att.alert_id = $1 ORDER BY t.occurred_at`,
      [alertId],
    );
    const transactions: TransactionView[] = txRows.map((t) => ({
      id: t.id,
      direction: t.direction,
      counterpartyName: t.counterparty_name,
      amountMinor: t.amount_minor,
      currency: t.currency,
      occurredAt: toIso(t.occurred_at),
      memo: t.memo,
    }));

    const analysisRows = await db.query<{
      id: string;
      model: string;
      prompt_version: number;
      narrative: string;
      risk_factors: { factor: string; evidenceIds: string[] }[];
      mitigating_factors: { factor: string; evidenceIds: string[] }[];
      recommendation: 'clear' | 'escalate' | 'needs_info';
      confidence_note: string;
      validated: boolean;
      created_at: Date | string;
    }>('SELECT * FROM ai_analyses WHERE alert_id = $1 ORDER BY created_at DESC LIMIT 1', [alertId]);
    const analysisRow = analysisRows[0];
    const analysis = analysisRow
      ? {
          id: analysisRow.id,
          model: analysisRow.model,
          promptVersion: analysisRow.prompt_version,
          narrative: analysisRow.narrative,
          riskFactors: analysisRow.risk_factors,
          mitigatingFactors: analysisRow.mitigating_factors,
          recommendation: analysisRow.recommendation,
          confidenceNote: analysisRow.confidence_note,
          validated: analysisRow.validated,
          createdAt: toIso(analysisRow.created_at),
        }
      : null;

    const counterpartyNames = [...new Set(txRows.map((t) => t.counterparty_name))];
    const screening: ScreeningView[] = [];
    if (counterpartyNames.length > 0) {
      const normalizedToOriginal = new Map(counterpartyNames.map((n) => [normalizeName(n), n]));
      const placeholders = [...normalizedToOriginal.keys()].map((_, i) => `$${i + 1}`).join(',');
      const screeningRows = await db.query<{
        subject_id: string;
        normalized_name: string;
        provider: string;
        best_score: number;
        candidate_refs: ScreeningView['candidates'];
        review_status: ScreeningView['reviewStatus'];
      }>(
        `SELECT DISTINCT ON (ss.id) ss.id AS subject_id, ss.normalized_name, sr.provider, sr.best_score, sr.candidate_refs, sr.review_status
         FROM screening_subjects ss JOIN screening_results sr ON sr.subject_id = ss.id
         WHERE ss.normalized_name IN (${placeholders})
         ORDER BY ss.id, sr.run_at DESC`,
        [...normalizedToOriginal.keys()],
      );
      for (const r of screeningRows) {
        screening.push({
          subjectId: r.subject_id,
          name: normalizedToOriginal.get(r.normalized_name) ?? r.normalized_name,
          provider: r.provider,
          bestScore: r.best_score,
          reviewStatus: r.review_status,
          candidates: r.candidate_refs,
        });
      }
    }

    const timelineParams: unknown[] = [alertId];
    let timelineWhere = `(entity = 'alert' AND entity_id = $1)`;
    if (row.case_id) {
      timelineParams.push(row.case_id);
      timelineWhere += ` OR (entity = 'case' AND entity_id = $${timelineParams.length})`;
    }
    timelineParams.push(row.customer_id);
    timelineWhere += ` OR (entity = 'customer' AND entity_id = $${timelineParams.length})`;
    const timelineRows = await db.query<{
      id: number;
      entity: string;
      entity_id: string;
      actor: string;
      action: string;
      evidence_ref: string | null;
      details: unknown;
      created_at: Date | string;
    }>(`SELECT * FROM audit_events WHERE ${timelineWhere} ORDER BY created_at ASC, id ASC LIMIT 200`, timelineParams);
    const timeline: AuditEventView[] = timelineRows.map((r) => ({
      id: r.id,
      entity: r.entity,
      entityId: r.entity_id,
      actor: r.actor,
      action: r.action,
      evidenceRef: r.evidence_ref,
      details: r.details,
      createdAt: toIso(r.created_at),
    }));

    const detail: AlertDetail = {
      alert: { ...toListItem(row), evidence: row.evidence, clusterId: row.cluster_id },
      customer: {
        id: customer.id,
        name: customer.name,
        segment: customer.segment,
        onboardingRisk: customer.onboarding_risk,
        employerName: customer.employer_name,
      },
      case: caseDetail,
      transactions,
      analysis,
      screening,
      timeline,
    };
    res.json(detail);
  });

  router.post('/api/alerts/:id/investigate', async (req, res) => {
    const alertId = req.params.id!;
    const exists = await db.query('SELECT 1 FROM alerts WHERE id = $1', [alertId]);
    if (exists.length === 0) return res.status(404).json({ error: 'alert not found' } satisfies ApiError);
    // Same rule as the worker's awaitingHuman(): only undecided cases, or cases waiting for an officer
    // that nobody has acted on, are re-investigated. Say so instead of queueing a job that no-ops.
    const [c] = await db.query<{ disposition: string; acted: boolean }>(
      `SELECT c.disposition,
              EXISTS (SELECT 1 FROM case_alerts x JOIN alerts a ON a.id = x.alert_id
                      WHERE x.case_id = c.id AND a.status NOT IN ('open', 'investigating')) AS acted
       FROM case_alerts ca JOIN cases c ON c.id = ca.case_id WHERE ca.alert_id = $1`,
      [alertId],
    );
    if (c && !(c.disposition === 'pending' || (c.disposition === 'human_review' && !c.acted))) {
      return res.status(409).json({
        error: `case already decided (${c.disposition.replace('_', ' ')}); re-run applies to cases waiting for an officer`,
      } satisfies ApiError);
    }
    await db.query(
      `INSERT INTO audit_events (entity, entity_id, actor, action, details) VALUES ('alert', $1, 'officer', 'recheck_requested', $2)`,
      [alertId, JSON.stringify({})],
    );
    await queue.enqueue('investigate' satisfies QueueName, { alertId, recheck: true }, { key: `investigate:${alertId}:manual:${Date.now()}` });
    res.status(202).json({ ok: true });
  });

  const ALLOWED_FROM: Record<'clear' | 'escalate' | 'reopen', AlertStatus[]> = {
    clear: ['open', 'investigating', 'escalated'],
    escalate: ['open', 'investigating'],
    reopen: ['cleared', 'escalated'],
  };

  router.post('/api/alerts/:id/decision', async (req, res) => {
    const parsed = DecisionRequestSchema.safeParse(req.body);
    if (!parsed.success) return badRequest(res, parsed.error);
    const { action, note } = parsed.data;
    const alertId = req.params.id!;

    const alertRows = await db.query<{ status: AlertStatus; case_id: string | null }>(
      `SELECT a.status, ca.case_id FROM alerts a LEFT JOIN case_alerts ca ON ca.alert_id = a.id WHERE a.id = $1`,
      [alertId],
    );
    const alertRow = alertRows[0];
    if (!alertRow) return res.status(404).json({ error: 'alert not found' } satisfies ApiError);
    if (!ALLOWED_FROM[action].includes(alertRow.status)) {
      return res.status(409).json({ error: `cannot ${action} an alert with status '${alertRow.status}'` } satisfies ApiError);
    }

    const auditAction = action === 'clear' ? 'officer_clear' : action === 'escalate' ? 'officer_escalate' : 'officer_reopen';
    const newStatus: AlertStatus = action === 'clear' ? 'cleared' : action === 'escalate' ? 'escalated' : 'open';

    await db.transaction(async (tx) => {
      await tx.query('UPDATE alerts SET status = $1 WHERE id = $2', [newStatus, alertId]);
      await tx.query(
        `INSERT INTO audit_events (entity, entity_id, actor, action, details)
         VALUES ('alert', $1, 'officer', $2, $3)`,
        [alertId, auditAction, JSON.stringify({ note, previousStatus: alertRow.status })],
      );

      if (!alertRow.case_id) return;
      if (action === 'clear') {
        const remaining = await tx.query<{ status: AlertStatus }>('SELECT status FROM alerts WHERE id IN (SELECT alert_id FROM case_alerts WHERE case_id = $1)', [
          alertRow.case_id,
        ]);
        const allResolved = remaining.every((r) => r.status === 'cleared' || r.status === 'closed');
        if (allResolved) {
          await tx.query(`UPDATE cases SET disposition = 'cleared', decided_by = 'officer', decided_at = now() WHERE id = $1`, [alertRow.case_id]);
        }
      } else if (action === 'escalate') {
        await tx.query(`UPDATE cases SET disposition = 'escalated' WHERE id = $1`, [alertRow.case_id]);
      } else {
        await tx.query(`UPDATE cases SET disposition = 'pending', decided_by = NULL, decided_at = NULL WHERE id = $1`, [alertRow.case_id]);
      }
    });

    res.json({ ok: true });
  });

  router.patch('/api/cases/:id/sar', async (req, res) => {
    const parsed = SarUpdateRequestSchema.safeParse(req.body);
    if (!parsed.success) return badRequest(res, parsed.error);
    const { sarDraft, action, note } = parsed.data;
    const caseId = req.params.id!;

    const caseRows = await db.query<{ disposition: Disposition }>('SELECT disposition FROM cases WHERE id = $1', [caseId]);
    const caseRow = caseRows[0];
    if (!caseRow) return res.status(404).json({ error: 'case not found' } satisfies ApiError);
    if ((sarDraft !== undefined || action !== undefined) && caseRow.disposition !== 'escalated') {
      return res.status(409).json({ error: `case disposition is '${caseRow.disposition}', not 'escalated'` } satisfies ApiError);
    }

    // No regulator filing happens anywhere in this codebase: approving only records the officer's
    // decision and audit trail (HANDOFF.md §1: "no regulator filing").
    await db.transaction(async (tx) => {
      if (sarDraft !== undefined) {
        await tx.query('UPDATE cases SET sar_draft = $1 WHERE id = $2', [sarDraft, caseId]);
        await tx.query(
          `INSERT INTO audit_events (entity, entity_id, actor, action, details) VALUES ('case', $1, 'officer', 'sar_edited', $2)`,
          [caseId, JSON.stringify({ note: note ?? null })],
        );
      }
      if (action === 'approve') {
        await tx.query(`UPDATE cases SET disposition = 'sar_approved', decided_by = 'officer', decided_at = now() WHERE id = $1`, [caseId]);
        await tx.query(
          `INSERT INTO audit_events (entity, entity_id, actor, action, details) VALUES ('case', $1, 'officer', 'sar_approved', $2)`,
          [caseId, JSON.stringify({ note })],
        );
      } else if (action === 'reject') {
        await tx.query(`UPDATE cases SET disposition = 'sar_rejected', decided_by = 'officer', decided_at = now() WHERE id = $1`, [caseId]);
        await tx.query(
          `INSERT INTO audit_events (entity, entity_id, actor, action, details) VALUES ('case', $1, 'officer', 'sar_rejected', $2)`,
          [caseId, JSON.stringify({ note })],
        );
      }
    });

    res.json({ ok: true });
  });

  return router;
}
