// The only gate between a model's raw output and anything being stored or acted on
// (HANDOFF.md §1: AI output citing a transaction/customer ID not in the case file is rejected).
import { AiAnalysisSchema, type AiAnalysis, type CaseFile } from './types.js';

export type ValidationResult = { ok: true; analysis: AiAnalysis } | { ok: false; reason: string; analysis?: AiAnalysis };

const MAX_LISTED_IDS = 10;

export function validateAnalysis(raw: unknown, caseFile: CaseFile): ValidationResult {
  const parsed = AiAnalysisSchema.safeParse(raw);
  if (!parsed.success) {
    const reason = parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
    return { ok: false, reason: `schema validation failed: ${reason}` };
  }
  const analysis = parsed.data;

  const allowed = new Set(caseFile.evidenceIds);
  const cited = new Set<string>();
  for (const factor of [...analysis.riskFactors, ...analysis.mitigatingFactors]) {
    for (const id of factor.evidenceIds) cited.add(id);
  }
  const unknownIds = [...cited].filter((id) => !allowed.has(id));
  if (unknownIds.length > 0) {
    const listed = unknownIds.slice(0, MAX_LISTED_IDS).join(', ');
    const suffix = unknownIds.length > MAX_LISTED_IDS ? `, +${unknownIds.length - MAX_LISTED_IDS} more` : '';
    return { ok: false, reason: `cites evidence IDs not in the case file: ${listed}${suffix}`, analysis };
  }

  return { ok: true, analysis };
}
