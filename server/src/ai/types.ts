// Contract between the case builder, the AI investigator and the disposition step.
// The AI only ever sees a CaseFile and can only recommend; clearance is decided in code (disposition/).
import { z } from 'zod';

const Factor = z.object({ factor: z.string().min(1), evidenceIds: z.array(z.string()).min(1) });

export const AiAnalysisSchema = z.object({
  narrative: z.string().min(1),
  riskFactors: z.array(Factor),
  mitigatingFactors: z.array(Factor),
  recommendation: z.enum(['clear', 'escalate', 'needs_info']),
  confidenceNote: z.string(),
});
export type AiAnalysis = z.infer<typeof AiAnalysisSchema>;

export interface CaseFile {
  caseId: string;
  customerId: string;
  /** Every ID the AI may cite (alert, transaction, customer, screening subject). Anything else → rejected. */
  evidenceIds: string[];
  /** The case contents sent to the model (alerts, rule versions, profile, aggregates, transactions, screening, cluster, prior alerts). */
  [section: string]: unknown;
}

export interface Investigator {
  model: string;
  /** Model that actually answered the last call, if different from `model` (e.g. a fallback). */
  lastModelUsed?: string;
  promptVersion: number;
  /** Returns the model's raw JSON; the caller validates it with validateAnalysis(). Throws on transport/API failure. */
  investigate(caseFile: CaseFile): Promise<unknown>;
  /** Drafts a SAR from the case file and a validated analysis. Throws on failure. */
  draftSar(caseFile: CaseFile, analysis: AiAnalysis): Promise<string>;
}
