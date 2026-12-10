import type { InProcessQueue } from '../in-process.js';
import type { ScreeningProvider } from '../../screening/provider.js';
import { SyntheticWatchlistProvider } from '../../screening/synthetic.js';
import type { Investigator } from '../../ai/types.js';
import { makeInvestigator } from '../../ai/fake.js';
import { detectWorker } from './detect.js';
import { makeScreenWorker } from './screen.js';
import { makeInvestigateWorker } from './investigate.js';

export interface RegisterWorkersOptions {
  /** Defaults to the always-available synthetic watchlist so existing callers need not change. */
  screeningProvider?: ScreeningProvider;
  /** Defaults to makeInvestigator(process.env) (real Gemini if configured, else the fake). */
  investigator?: Investigator;
}

/** Registers every worker this milestone ships. Later milestones add network/score/notify. */
export function registerWorkers(q: InProcessQueue, opts: RegisterWorkersOptions = {}): void {
  q.register('detect', detectWorker);
  q.register('screen', makeScreenWorker(opts.screeningProvider ?? new SyntheticWatchlistProvider()));
  q.register('investigate', makeInvestigateWorker(opts.investigator ?? makeInvestigator(process.env)));
}
