// Guaranteed-available screening provider: a small invented watchlist, scored with
// nameScore. This is the demo's always-on path; hosted providers are optional add-ons.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { nameScore } from './match.js';
import type { ScreeningCandidate, ScreeningEntityType, ScreeningProvider, ScreeningResult } from './provider.js';

interface WatchlistEntry {
  id: string;
  name: string;
  type: ScreeningEntityType;
  program?: string;
}

const watchlistPath = fileURLToPath(new URL('./watchlist.json', import.meta.url));
const watchlist: WatchlistEntry[] = JSON.parse(readFileSync(watchlistPath, 'utf8')).entries;

const CANDIDATE_CUTOFF = 0.7;

export class SyntheticWatchlistProvider implements ScreeningProvider {
  name = 'synthetic-watchlist';

  async screen(name: string, entityType: ScreeningEntityType): Promise<ScreeningResult> {
    const candidates: ScreeningCandidate[] = [];
    let bestScore = 0;
    for (const entry of watchlist) {
      if (entry.type !== entityType) continue;
      const score = nameScore(name, entry.name);
      if (score > bestScore) bestScore = score;
      if (score >= CANDIDATE_CUTOFF) candidates.push({ listedName: entry.name, listId: entry.id, score, program: entry.program });
    }
    candidates.sort((a, b) => b.score - a.score);
    return { provider: this.name, bestScore, candidates };
  }
}
