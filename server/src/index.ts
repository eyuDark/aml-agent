// Entry point: opens the DB, migrates, wires the in-process pipeline, and serves the API.
import { env } from './env.js';
import { migrate, openDb } from './db/index.js';
import { acquireLock, releaseLock } from './db/lock.js';
import { InProcessQueue } from './pipeline/in-process.js';
import { registerWorkers } from './pipeline/workers/index.js';
import { SyntheticWatchlistProvider } from './screening/synthetic.js';
import { circleKeyResolver } from './ingest/circle.js';
import { createApp } from './api/app.js';

const usingPglite = !env.DATABASE_URL;
if (usingPglite) acquireLock();

if (!env.CIRCLE_API_KEY) {
  console.warn('CIRCLE_API_KEY is not set; the Circle webhook will return 503 until it is configured.');
}

const db = await openDb();
await migrate(db);

const queue = new InProcessQueue(db);
registerWorkers(queue, { screeningProvider: new SyntheticWatchlistProvider() });
// Resumes jobs left running/pending by a prior crash (durable queue; see 002_jobs.sql).
const recovered = await queue.recover();
console.log(`recovered ${recovered} job(s)`);

const app = createApp({
  db,
  queue,
  circle: {
    getPublicKey: circleKeyResolver(env.CIRCLE_API_KEY),
    usdcTokenIds: env.CIRCLE_USDC_TOKEN_IDS,
    environment: env.CIRCLE_ENVIRONMENT,
  },
});

const server = app.listen(env.PORT, () => {
  console.log(`listening on :${env.PORT}`);
});

let shuttingDown = false;
function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  if (usingPglite) releaseLock();
  server.close(() => process.exit(0));
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('exit', () => {
  if (usingPglite) releaseLock();
});
