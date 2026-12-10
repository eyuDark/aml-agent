// Entry point: opens the DB, migrates, wires the in-process pipeline, and serves the API.
import { env } from './env.js';
import { migrate, openDb } from './db/index.js';
import { acquireLock, releaseLock } from './db/lock.js';
import { InProcessQueue } from './pipeline/in-process.js';
import { registerWorkers } from './pipeline/workers/index.js';
import { SyntheticWatchlistProvider } from './screening/synthetic.js';
import { circleKeyResolver } from './ingest/circle.js';
import { createApp } from './api/app.js';
import { makeNotifier } from './notify/telegram.js';
import { buildDigest, digestKey, formatDigest } from './jobs/digest.js';
import { runSweep } from './jobs/sweep.js';
import { errMsg, logger } from './lib/log.js';

const log = logger('server');

const usingPglite = !env.DATABASE_URL;
if (usingPglite) acquireLock();

if (!env.CIRCLE_API_KEY) {
  log.warn('CIRCLE_API_KEY not set: the Circle webhook will return 503 until it is configured');
}

const db = await openDb();
await migrate(db);

log.info('database ready', { db: usingPglite ? 'pglite (server/.data)' : 'postgres (DATABASE_URL)' });

const queue = new InProcessQueue(db, { verboseQueues: ['*'] }); // log every job start/finish
const notifier = makeNotifier(process.env, db);
registerWorkers(queue, { screeningProvider: new SyntheticWatchlistProvider(), notifier });
// Resumes jobs left running/pending by a prior crash (durable queue; see 002_jobs.sql).
const recovered = await queue.recover();
log.info('job queue ready', { recovered_jobs: recovered });
log.info('config', {
  telegram: env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID ? 'on' : 'off (messages skipped)',
  public_base_url: env.PUBLIC_BASE_URL || '(not set — Telegram links will not open)',
  scheduler: env.SCHEDULER === 'local' ? 'local (hourly sweep, 08:00 digest)' : 'off',
});

const app = createApp({
  db,
  queue,
  circle: {
    getPublicKey: circleKeyResolver(env.CIRCLE_API_KEY),
    usdcTokenIds: env.CIRCLE_USDC_TOKEN_IDS,
    environment: env.CIRCLE_ENVIRONMENT,
  },
  notifier,
});

// Local scheduler: an hourly sweep + a daily 08:00 Africa/Addis_Ababa digest, in-process. In
// deployment, SCHEDULER stays unset and an external cron hits /api/jobs/{sweep,digest} instead.
let schedulerTimers: NodeJS.Timeout[] = [];
if (env.SCHEDULER === 'local') {
  const hourMs = 60 * 60 * 1000;
  schedulerTimers.push(
    setInterval(() => {
      runSweep(db, queue, new Date())
        .then((r) => log.info('scheduled sweep done', { ...r }))
        .catch((e) => log.error('scheduled sweep failed', { error: errMsg(e) }));
    }, hourMs),
  );

  function msUntilNextAddis08(now: Date): number {
    // Africa/Addis_Ababa is a fixed UTC+3 offset (no DST), so 08:00 local is always 05:00 UTC.
    const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 5, 0, 0, 0));
    if (next.getTime() <= now.getTime()) next.setUTCDate(next.getUTCDate() + 1);
    return next.getTime() - now.getTime();
  }
  function scheduleDigest(): void {
    const timer = setTimeout(async () => {
      try {
        const now = new Date();
        const digest = await buildDigest(db, now);
        const status = await notifier.send(digestKey(now), formatDigest(digest));
        log.info('scheduled digest done', { status });
      } catch (e) {
        log.error('scheduled digest failed', { error: errMsg(e) });
      } finally {
        scheduleDigest();
      }
    }, msUntilNextAddis08(new Date()));
    schedulerTimers.push(timer);
  }
  scheduleDigest();
}

const server = app.listen(env.PORT, () => {
  log.info(`listening on http://localhost:${env.PORT}`, { ui: 'served from web/dist if built' });
});

let shuttingDown = false;
function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const t of schedulerTimers) clearTimeout(t);
  if (usingPglite) releaseLock();
  server.close(() => process.exit(0));
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('exit', () => {
  if (usingPglite) releaseLock();
});
