// Notifies an officer channel when investigate.ts escalates a case or routes it to a human.
// The message leaves our system (Telegram), so it carries only ids/rule-ids/severity — never
// customer names or wallet addresses (HANDOFF.md data-handling rule).
import { env } from '../../env.js';
import type { Notifier } from '../../notify/telegram.js';
import type { Worker } from '../queue.js';

const SEVERITY_RANK: Record<string, number> = { low: 0, medium: 1, high: 2 };

function ruleIdOf(ruleVersionId: string): string {
  return ruleVersionId.split('@')[0] ?? ruleVersionId;
}

export function makeNotifyWorker(notifier: Notifier): Worker {
  return async (payload: { caseId: string; kind: 'escalated' | 'human_review' }, ctx) => {
    const rows = await ctx.db.query<{ id: string; rule_version_id: string; severity: string; customer_id: string; created_at: Date | string }>(
      `SELECT a.id, a.rule_version_id, a.severity, a.customer_id, a.created_at
       FROM case_alerts ca JOIN alerts a ON a.id = ca.alert_id
       WHERE ca.case_id = $1
       ORDER BY a.created_at ASC, a.id ASC`,
      [payload.caseId],
    );
    if (rows.length === 0) throw new Error(`notify: no alerts found for case ${payload.caseId}`);

    const customerId = rows[0]!.customer_id;
    const firstAlertId = rows[0]!.id;
    const rules = [...new Set(rows.map((r) => ruleIdOf(r.rule_version_id)))].join(', ');
    const severity = rows.reduce((worst, r) => (SEVERITY_RANK[r.severity]! > SEVERITY_RANK[worst]! ? r.severity : worst), rows[0]!.severity);

    const action = payload.kind === 'escalated' ? 'escalated' : 'needs officer review';
    const text = `[AML] Case ${payload.caseId} ${action} — customer ${customerId} — rules: ${rules} — severity: ${severity} — ${env.PUBLIC_BASE_URL}/#/alerts/${firstAlertId}`;

    const status = await notifier.send(`notify:${payload.caseId}:${payload.kind}`, text);

    await ctx.db.query(
      `INSERT INTO audit_events (entity, entity_id, actor, action, details) VALUES ('case', $1, 'agent', 'notified', $2)`,
      [payload.caseId, JSON.stringify({ kind: payload.kind, status })],
    );
  };
}
