// Screens one counterparty name against a sanctions/PEP watchlist via a ScreeningProvider, with a
// per-subject cache (screening_subjects/screening_results). AI/automation never clears a match
// (HANDOFF.md §1): this only ever reports 'clear' or 'pending_review'; what happens with a
// 'pending_review' subject is decided by the caller (the screen worker raises the alert).
import { createHash } from 'node:crypto';
import type { Db } from '../db/index.js';
import { normalizeName } from './match.js';
import { POTENTIAL_MATCH_THRESHOLD, type ScreeningCandidate, type ScreeningEntityType, type ScreeningProvider } from './provider.js';

/** shortcut: names longer than this are truncated for matching, not rejected; noted in the audit event. */
const MAX_NAME_LENGTH = 200;

export type ReviewStatus = 'clear' | 'pending_review' | 'confirmed_match' | 'dismissed';

export interface ScreenCounterpartyResult {
  subjectId: string;
  result: { provider: string; bestScore: number; candidates: ScreeningCandidate[] };
  reviewStatus: ReviewStatus;
}

function subjectId(normalized: string, entityType: ScreeningEntityType, country: string): string {
  return `scr_${createHash('sha256').update(`${normalized}|${entityType}|${country}`).digest('hex').slice(0, 16)}`;
}

export async function screenCounterparty(
  db: Db,
  provider: ScreeningProvider,
  name: string,
  entityType: ScreeningEntityType = 'person',
  now: Date = new Date(),
): Promise<ScreenCounterpartyResult> {
  const truncated = name.length > MAX_NAME_LENGTH;
  const capped = truncated ? name.slice(0, MAX_NAME_LENGTH) : name;
  const normalized = normalizeName(capped);
  const country = ''; // no country signal available from a counterparty name alone
  const id = subjectId(normalized, entityType, country);

  await db.query(
    `INSERT INTO screening_subjects (id, normalized_name, entity_type, country) VALUES ($1,$2,$3,$4)
     ON CONFLICT (normalized_name, entity_type, country) DO NOTHING`,
    [id, normalized, entityType, country],
  );

  const cached = await db.query<{ provider: string; best_score: number; candidate_refs: ScreeningCandidate[]; review_status: ReviewStatus }>(
    `SELECT provider, best_score, candidate_refs, review_status FROM screening_results
     WHERE subject_id = $1 AND provider = $2 ORDER BY run_at DESC LIMIT 1`,
    [id, provider.name],
  );
  if (cached.length > 0) {
    const row = cached[0]!;
    return {
      subjectId: id,
      result: { provider: row.provider, bestScore: row.best_score, candidates: row.candidate_refs },
      reviewStatus: row.review_status,
    };
  }

  const result = await provider.screen(capped, entityType);
  const reviewStatus: ReviewStatus = result.bestScore >= POTENTIAL_MATCH_THRESHOLD ? 'pending_review' : 'clear';
  const resultId = `scrres_${createHash('sha256').update(`${id}|${provider.name}|${now.toISOString()}|${Math.random()}`).digest('hex').slice(0, 16)}`;

  await db.query(
    `INSERT INTO screening_results (id, subject_id, provider, run_at, best_score, candidate_refs, review_status)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [resultId, id, result.provider, now.toISOString(), result.bestScore, JSON.stringify(result.candidates), reviewStatus],
  );
  await db.query(
    `INSERT INTO audit_events (entity, entity_id, actor, action, details)
     VALUES ('screening_subject', $1, 'agent', 'screened', $2)`,
    [id, JSON.stringify({ provider: result.provider, bestScore: result.bestScore, threshold: POTENTIAL_MATCH_THRESHOLD, truncated })],
  );

  return { subjectId: id, result: { provider: result.provider, bestScore: result.bestScore, candidates: result.candidates }, reviewStatus };
}

/**
 * True if every outbound counterparty this customer has ever paid has a latest screening result
 * of 'clear' (or was never screened at all, e.g. a wallet address or one of our own customers).
 * Used by the payroll clearance policy (disposition/payroll.ts), which never clears a customer
 * with any open screening concern.
 */
export async function isScreeningClear(db: Db, customerId: string): Promise<boolean> {
  const outbound = await db.query<{ counterparty_name: string }>(
    `SELECT DISTINCT counterparty_name FROM transactions WHERE customer_id = $1 AND direction = 'out' AND status = 'complete'`,
    [customerId],
  );
  for (const { counterparty_name } of outbound) {
    const id = subjectId(normalizeName(counterparty_name), 'person', '');
    const rows = await db.query<{ review_status: ReviewStatus }>(
      `SELECT review_status FROM screening_results WHERE subject_id = $1 ORDER BY run_at DESC LIMIT 1`,
      [id],
    );
    if (rows[0] && rows[0].review_status !== 'clear') return false;
  }
  return true;
}
