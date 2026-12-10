// Daily officer digest. Computed from SQL only (never the LLM) — HANDOFF.md §1: nothing that
// touches alert disposition may depend on a model call succeeding.
import type { Db } from '../db/index.js';

export interface Digest {
  windowStart: string;
  windowEnd: string;
  alertsByRule: { rule: string; count: number }[];
  autoClearedCount: number;
  autoClearedReasons: { reason: string; count: number }[];
  escalatedCount: number;
  routedToHumanCount: number;
  unresolvedOlderThan48hCount: number;
  slaOverdueCount: number;
  suspectedRingsCount: number;
  deadLetteredJobsCount: number;
}

function ruleIdOf(ruleVersionId: string): string {
  return ruleVersionId.split('@')[0] ?? ruleVersionId;
}

export async function buildDigest(db: Db, now: Date): Promise<Digest> {
  const windowStart = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const dayAgo48h = new Date(now.getTime() - 48 * 60 * 60 * 1000);

  const alertRows = await db.query<{ rule_version_id: string; n: number }>(
    `SELECT rule_version_id, count(*)::int AS n FROM alerts WHERE created_at >= $1 AND created_at < $2 GROUP BY rule_version_id`,
    [windowStart.toISOString(), now.toISOString()],
  );
  const byRule = new Map<string, number>();
  for (const r of alertRows) byRule.set(ruleIdOf(r.rule_version_id), (byRule.get(ruleIdOf(r.rule_version_id)) ?? 0) + r.n);
  const alertsByRule = [...byRule.entries()].map(([rule, count]) => ({ rule, count })).sort((a, b) => b.count - a.count);

  const autoClearedRows = await db.query<{ details: { policyVersion?: string } }>(
    `SELECT details FROM audit_events WHERE entity = 'case' AND action = 'auto_cleared' AND created_at >= $1 AND created_at < $2`,
    [windowStart.toISOString(), now.toISOString()],
  );
  const reasonCounts = new Map<string, number>();
  for (const r of autoClearedRows) {
    const reason = r.details?.policyVersion ?? 'unknown';
    reasonCounts.set(reason, (reasonCounts.get(reason) ?? 0) + 1);
  }
  const autoClearedReasons = [...reasonCounts.entries()].map(([reason, count]) => ({ reason, count }));

  const [escalated] = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM audit_events WHERE entity = 'case' AND action = 'escalated' AND created_at >= $1 AND created_at < $2`,
    [windowStart.toISOString(), now.toISOString()],
  );
  const [routedToHuman] = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM audit_events WHERE entity = 'case' AND action = 'routed_to_human' AND created_at >= $1 AND created_at < $2`,
    [windowStart.toISOString(), now.toISOString()],
  );
  const [unresolvedOld] = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM alerts WHERE status IN ('open','investigating','escalated') AND created_at < $1`,
    [dayAgo48h.toISOString()],
  );
  const [slaOverdue] = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM alerts WHERE status IN ('open','investigating','escalated') AND sla_due_at < $1`,
    [now.toISOString()],
  );
  const [suspectedRings] = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM network_clusters WHERE status = 'suspected' AND detected_at >= $1 AND detected_at < $2`,
    [windowStart.toISOString(), now.toISOString()],
  );
  const [deadLettered] = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM jobs WHERE status = 'dead_lettered'`);

  return {
    windowStart: windowStart.toISOString(),
    windowEnd: now.toISOString(),
    alertsByRule,
    autoClearedCount: autoClearedRows.length,
    autoClearedReasons,
    escalatedCount: escalated?.n ?? 0,
    routedToHumanCount: routedToHuman?.n ?? 0,
    unresolvedOlderThan48hCount: unresolvedOld?.n ?? 0,
    slaOverdueCount: slaOverdue?.n ?? 0,
    suspectedRingsCount: suspectedRings?.n ?? 0,
    deadLetteredJobsCount: deadLettered?.n ?? 0,
  };
}

export function formatDigest(d: Digest): string {
  const rules = d.alertsByRule.length > 0 ? d.alertsByRule.map((r) => `${r.rule}: ${r.count}`).join(', ') : 'none';
  const reasons = d.autoClearedReasons.length > 0 ? d.autoClearedReasons.map((r) => `${r.reason}: ${r.count}`).join(', ') : 'none';
  return [
    `[AML] Daily digest ${d.windowStart} -> ${d.windowEnd}`,
    `Alerts raised by rule: ${rules}`,
    `Auto-cleared: ${d.autoClearedCount} (${reasons})`,
    `Escalated: ${d.escalatedCount}`,
    `Routed to human: ${d.routedToHumanCount}`,
    `Unresolved alerts older than 48h: ${d.unresolvedOlderThan48hCount}`,
    `SLA overdue: ${d.slaOverdueCount}`,
    `Suspected rings detected: ${d.suspectedRingsCount}`,
    `Dead-lettered jobs: ${d.deadLetteredJobsCount}`,
  ].join('\n');
}

/** Digest key, one per calendar day in Africa/Addis_Ababa (fixed UTC+3, no DST). */
export function digestKey(now: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Addis_Ababa', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  return `digest:${parts}`; // en-CA formats as YYYY-MM-DD
}
