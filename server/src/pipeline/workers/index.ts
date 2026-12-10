import type { Db } from '../../db/index.js';
import type { InProcessQueue } from '../in-process.js';
import type { ScreeningProvider } from '../../screening/provider.js';
import { SyntheticWatchlistProvider } from '../../screening/synthetic.js';
import type { Investigator } from '../../ai/types.js';
import { makeInvestigator } from '../../ai/fake.js';
import type { Notifier } from '../../notify/telegram.js';
import { makeNotifier } from '../../notify/telegram.js';
import { detectWorker } from './detect.js';
import { makeScreenWorker } from './screen.js';
import { networkWorker } from './network.js';
import { makeInvestigateWorker } from './investigate.js';
import { scoreWorker } from './score.js';
import { makeNotifyWorker } from './notify.js';

export interface RegisterWorkersOptions {
  /** Defaults to the always-available synthetic watchlist so existing callers need not change. */
  screeningProvider?: ScreeningProvider;
  /** Defaults to makeInvestigator(process.env) (real Gemini if configured, else the fake). */
  investigator?: Investigator;
  /** Defaults to makeNotifier(process.env, db) (real Telegram if configured, else a no-op). */
  notifier?: Notifier;
  /** Only used to build the default notifier above when `notifier` isn't given. */
  db?: Db;
}

/** Registers every worker this milestone ships. */
export function registerWorkers(q: InProcessQueue, opts: RegisterWorkersOptions = {}): void {
  q.register('detect', detectWorker);
  q.register('screen', makeScreenWorker(opts.screeningProvider ?? new SyntheticWatchlistProvider()));
  q.register('network', networkWorker);
  q.register('investigate', makeInvestigateWorker(opts.investigator ?? makeInvestigator(process.env)));
  q.register('score', scoreWorker);
  q.register('notify', makeNotifyWorker(opts.notifier ?? makeNotifier(process.env, opts.db ?? q.db)));
}
