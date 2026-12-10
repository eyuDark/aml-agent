// Persists one ai_analyses row for one alert, plus the audit trail (HANDOFF.md §1: every
// automated action is audited with model/policy version and evidence).
import { randomUUID } from 'node:crypto';
import type { Db } from '../db/index.js';
import type { AiAnalysis } from './types.js';

export interface SaveAnalysisInput {
  alertId: string;
  investigator: { model: string; lastModelUsed?: string; promptVersion: number };
  /** The validated analysis, or null when rejected (schema failure or an unknown evidence ID). */
  analysis: AiAnalysis | null;
  /** The model's raw response. Accepted for symmetry with Investigator.investigate()'s return
   *  type; there is no ai_analyses column for it yet — add one in a future migration if
   *  debugging a rejection ever needs the raw payload. */
  raw: unknown;
  validated: boolean;
  reason?: string;
}

export async function saveAnalysis(db: Db, input: SaveAnalysisInput): Promise<string> {
  const id = `aia_${randomUUID().replace(/-/g, '').slice(0, 20)}`;

  const fields = input.validated
    ? (() => {
        if (!input.analysis) throw new Error('saveAnalysis: validated=true requires analysis');
        return {
          narrative: input.analysis.narrative,
          riskFactors: input.analysis.riskFactors,
          mitigatingFactors: input.analysis.mitigatingFactors,
          recommendation: input.analysis.recommendation,
          confidenceNote: input.analysis.confidenceNote,
        };
      })()
    : {
        narrative: `REJECTED: ${input.reason ?? 'unknown validation failure'}`,
        riskFactors: [] as AiAnalysis['riskFactors'],
        mitigatingFactors: [] as AiAnalysis['mitigatingFactors'],
        recommendation: 'escalate' as const,
        confidenceNote: '',
      };

  await db.query(
    `INSERT INTO ai_analyses (id, alert_id, model, prompt_version, narrative, risk_factors, mitigating_factors, recommendation, confidence_note, validated)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [
      id,
      input.alertId,
      input.investigator.lastModelUsed ?? input.investigator.model,
      input.investigator.promptVersion,
      fields.narrative,
      JSON.stringify(fields.riskFactors),
      JSON.stringify(fields.mitigatingFactors),
      fields.recommendation,
      fields.confidenceNote,
      input.validated,
    ],
  );

  await db.query(
    `INSERT INTO audit_events (entity, entity_id, actor, action, details)
     VALUES ('alert', $1, 'agent', 'ai_analysis', $2)`,
    [
      input.alertId,
      JSON.stringify({
        model: input.investigator.lastModelUsed ?? input.investigator.model,
        promptVersion: input.investigator.promptVersion,
        validated: input.validated,
        recommendation: fields.recommendation,
        // Rejected output is evidence too: keep why, and a bounded copy of what the model said.
        ...(input.validated ? {} : { reason: input.reason, raw: JSON.stringify(input.raw ?? null).slice(0, 2000) }),
      }),
    ],
  );

  return id;
}
