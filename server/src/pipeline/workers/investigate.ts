// Investigates one alert's case: builds the case file, gets the AI's analysis, validates it, and
// applies the deterministic disposition (HANDOFF.md §1: AI can only ever block a clearance; it
// never authorises one, never sets a risk score, never changes a rule; sanctions/mule-network
// alerts always go to a human; any failure here leaves the alert open, never cleared).
import { buildCaseFile } from '../../ai/case-file.js';
import { validateAnalysis } from '../../ai/validate.js';
import { saveAnalysis } from '../../ai/store.js';
import type { AiAnalysis, Investigator } from '../../ai/types.js';
import { assignCase } from '../../disposition/cases.js';
import { payrollPolicy, type PayrollPolicyResult } from '../../disposition/payroll.js';
import { loadCustomer, loadTransactions } from '../../db/repo.js';
import { isScreeningClear } from '../../screening/service.js';
import type { Db } from '../../db/index.js';
import type { Worker } from '../queue.js';

/** Rules HANDOFF §1 says must always reach a human; no policy or AI output can route around them. */
const HUMAN_ONLY_RULES = new Set(['potential_sanctions_match', 'mule_network']);

export interface DecideInput {
  hasHumanOnlyAlert: boolean;
  validation: { ok: true; analysis: AiAnalysis } | { ok: false; reason: string; analysis?: AiAnalysis };
  payroll: { met: boolean };
}

export type Disposition =
  | { kind: 'human_review'; reason: string }
  | { kind: 'escalated'; reason: string; wantsSar: boolean }
  | { kind: 'auto_cleared' };

/** Pure decision: given what's already known about the case, what disposition follows. No I/O. */
export function decide(input: DecideInput): Disposition {
  if (input.hasHumanOnlyAlert) {
    return { kind: 'human_review', reason: 'sanctions_or_mule_always_human' };
  }
  if (!input.validation.ok) {
    // No valid analysis to draft a SAR from; a human reviews the rejected output.
    return { kind: 'escalated', reason: 'ai_output_rejected', wantsSar: false };
  }
  if (input.payroll.met && input.validation.analysis.recommendation === 'clear') {
    return { kind: 'auto_cleared' };
  }
  if (input.validation.analysis.recommendation === 'escalate') {
    return { kind: 'escalated', reason: 'ai_recommended_escalate', wantsSar: true };
  }
  return {
    kind: 'human_review',
    reason: input.validation.analysis.recommendation === 'needs_info' ? 'ai_recommended_needs_info' : 'policy_not_met',
  };
}

async function setAlertsStatus(db: Pick<Db, 'query'>, alertIds: string[], status: string): Promise<void> {
  if (alertIds.length === 0) return;
  const placeholders = alertIds.map((_, i) => `$${i + 2}`).join(',');
  await db.query(`UPDATE alerts SET status = $1 WHERE id IN (${placeholders})`, [status, ...alertIds]);
}

export function makeInvestigateWorker(investigator: Investigator): Worker {
  return async (payload: { alertId: string }, ctx) => {
    const now = new Date();
    const assigned = await assignCase(ctx.db, payload.alertId, now);
    if (assigned.alreadyDecided) return;

    const placeholders = assigned.alertIds.map((_, i) => `$${i + 1}`).join(',');
    const alertRows = await ctx.db.query<{ id: string; rule_version_id: string; customer_id: string }>(
      `SELECT id, rule_version_id, customer_id FROM alerts WHERE id IN (${placeholders})`,
      assigned.alertIds,
    );
    const customerId = alertRows[0]!.customer_id;

    // Screening gate: investigate must never run ahead of screening for this customer's history.
    const screened = await ctx.db.query(
      `SELECT 1 FROM jobs WHERE queue = 'screen' AND job_key LIKE $1 AND status = 'succeeded'`,
      [`screen:${customerId}:%`],
    );
    if (screened.length === 0) throw new Error('screening pending');

    await setAlertsStatus(ctx.db, assigned.alertIds, 'investigating');

    // Everything from here on either ends in a committed decision or must leave the case exactly
    // as it was before this call (HANDOFF §1: a failure never leaves anything half-cleared).
    // `decided` is only set once that decision transaction has actually committed, so a later
    // failure (e.g. the notify enqueue) does not undo an already-committed, already-audited decision.
    let decided = false;
    try {
      const caseFile = await buildCaseFile(ctx.db, assigned.caseId, now);
      const raw = await investigator.investigate(caseFile);
      const validation = await validateAnalysis(raw, caseFile);

      const analysisIds: string[] = [];
      for (const alertId of assigned.alertIds) {
        const id = await saveAnalysis(ctx.db, {
          alertId,
          investigator,
          analysis: validation.ok ? validation.analysis : (validation.analysis ?? null),
          raw,
          validated: validation.ok,
          reason: validation.ok ? undefined : validation.reason,
        });
        analysisIds.push(id);
      }

      const hasHumanOnlyAlert = alertRows.some((r) => HUMAN_ONLY_RULES.has(r.rule_version_id.split('@')[0]!));

      const customer = await loadCustomer(ctx.db, customerId);
      const history = customer ? await loadTransactions(ctx.db, customerId) : [];
      const otherOpen = (
        await ctx.db.query<{ c: number }>(
          `SELECT count(*)::int AS c FROM alerts a
           WHERE a.customer_id = $1 AND a.status IN ('open', 'investigating', 'escalated')
             AND a.id NOT IN (SELECT alert_id FROM case_alerts WHERE case_id = $2)`,
          [customerId, assigned.caseId],
        )
      )[0]!.c;
      const screeningClear = await isScreeningClear(ctx.db, customerId);
      const alertsForPolicy = await Promise.all(
        alertRows.map(async (a) => ({
          ruleId: a.rule_version_id.split('@')[0]!,
          transactionIds: (
            await ctx.db.query<{ transaction_id: string }>('SELECT transaction_id FROM alert_transactions WHERE alert_id = $1', [a.id])
          ).map((r) => r.transaction_id),
        })),
      );
      const payroll: PayrollPolicyResult = customer
        ? payrollPolicy({
            alerts: alertsForPolicy,
            customer,
            history,
            otherOpenAlertCount: otherOpen,
            screeningClear,
            inSuspectedCluster: false, // network clustering lands in M9
          })
        : { met: false, version: 'payroll@1', reasons: ['customer not found'], evidence: {} };

      const decision = decide({ hasHumanOnlyAlert, validation, payroll: { met: payroll.met } });

      let sarDraft: string | null = null;
      let sarFailed = false;
      if (decision.kind === 'escalated' && decision.wantsSar && validation.ok) {
        try {
          sarDraft = await investigator.draftSar(caseFile, validation.analysis);
        } catch {
          sarFailed = true;
        }
      }

      await ctx.db.transaction(async (tx) => {
        if (decision.kind === 'auto_cleared') {
          await setAlertsStatus(tx, assigned.alertIds, 'cleared');
          await tx.query(
            `UPDATE cases SET disposition = 'auto_cleared', clearance_policy_version = 1, decided_by = 'agent:payroll@1', decided_at = now() WHERE id = $1`,
            [assigned.caseId],
          );
          await tx.query(
            `INSERT INTO audit_events (entity, entity_id, actor, action, details) VALUES ('case', $1, 'agent', 'auto_cleared', $2)`,
            [assigned.caseId, JSON.stringify({ policyVersion: 'payroll@1', evidence: payroll.evidence, aiAnalysisIds: analysisIds })],
          );
        } else if (decision.kind === 'escalated') {
          await setAlertsStatus(tx, assigned.alertIds, 'escalated');
          await tx.query(`UPDATE cases SET disposition = 'escalated', sar_draft = $2 WHERE id = $1`, [assigned.caseId, sarDraft]);
          await tx.query(
            `INSERT INTO audit_events (entity, entity_id, actor, action, details) VALUES ('case', $1, 'agent', 'escalated', $2)`,
            [assigned.caseId, JSON.stringify({ reason: decision.reason })],
          );
          if (sarFailed) {
            await tx.query(
              `INSERT INTO audit_events (entity, entity_id, actor, action, details) VALUES ('case', $1, 'agent', 'sar_draft_failed', $2)`,
              [assigned.caseId, JSON.stringify({})],
            );
          }
        } else {
          // human_review: alerts stay 'investigating' (= "with a human"); the agent is done here.
          await tx.query(`UPDATE cases SET disposition = 'human_review' WHERE id = $1`, [assigned.caseId]);
          await tx.query(
            `INSERT INTO audit_events (entity, entity_id, actor, action, details) VALUES ('case', $1, 'agent', 'routed_to_human', $2)`,
            [
              assigned.caseId,
              JSON.stringify({
                reason: decision.reason,
                payrollPolicyVersion: payroll.version,
                payrollReasons: payroll.reasons,
                aiAnalysisIds: analysisIds,
                validated: validation.ok,
                recommendation: validation.ok ? validation.analysis.recommendation : null,
              }),
            ],
          );
        }
      });
      decided = true;

      if (decision.kind !== 'auto_cleared') {
        const kind = decision.kind === 'escalated' ? 'escalated' : 'human_review';
        await ctx.queue.enqueue('notify', { caseId: assigned.caseId, kind }, { key: `notify:${assigned.caseId}:${kind}` });
      }
    } catch (e) {
      if (!decided) {
        await setAlertsStatus(ctx.db, assigned.alertIds, 'open'); // never leave 'investigating' on failure
        await ctx.db.query(`UPDATE cases SET disposition = 'pending' WHERE id = $1 AND disposition = 'pending'`, [assigned.caseId]);
      }
      throw e;
    }
  };
}
