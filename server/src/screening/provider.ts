// Screening provider contract. AI/automation never clears a potential match (HANDOFF.md §1):
// a provider only ever reports a score; what happens with it is decided elsewhere.

export type ScreeningEntityType = 'person' | 'organization';

export interface ScreeningCandidate {
  listedName: string;
  listId: string;
  score: number;
  program?: string;
}

export interface ScreeningResult {
  provider: string;
  /** Best similarity found against the list, 0..1, even if below the reporting cutoff. */
  bestScore: number;
  /** Candidates at or above 0.70, sorted by score descending. */
  candidates: ScreeningCandidate[];
}

export interface ScreeningProvider {
  name: string;
  screen(name: string, entityType: ScreeningEntityType): Promise<ScreeningResult>;
}

/** Score at/above which a screening result becomes a potential_sanctions_match candidate. */
export const POTENTIAL_MATCH_THRESHOLD = 0.85;
