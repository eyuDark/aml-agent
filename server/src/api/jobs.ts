// Scheduler-facing endpoints (hit by an external cron or src/index.ts's local SCHEDULER timers).
// Shared-secret auth only: these run unattended, with no officer session to check.
import { createHash, timingSafeEqual } from 'node:crypto';
import { logger } from '../lib/log.js';

import { Router } from 'express';
import { env } from '../env.js';
import type { Db } from '../db/index.js';
import type { JobQueue } from '../pipeline/queue.js';
import type { Notifier } from '../notify/telegram.js';
import { buildDigest, digestKey, formatDigest } from '../jobs/digest.js';
import { runSweep } from '../jobs/sweep.js';
import type { ApiError } from './contract.js';

const jobsLog = logger('jobs');

function secretMatches(provided: string, expected: string): boolean {
  // Hash both sides to a fixed length so the comparison doesn't leak the secret's length.
  const digest = (s: string) => createHash('sha256').update(s).digest();
  return timingSafeEqual(digest(provided), digest(expected));
}

export function createJobsRouter(db: Db, queue: JobQueue, notifier: Notifier): Router {
  const router = Router();

  router.use('/api/jobs', (req, res, next) => {
    const secret = env.JOBS_SECRET;
    if (!secret) return res.status(503).json({ error: 'jobs disabled: JOBS_SECRET not set' } satisfies ApiError);
    const provided = req.header('x-jobs-secret') ?? '';
    if (!provided || !secretMatches(provided, secret)) return res.status(401).json({ error: 'unauthorized' } satisfies ApiError);
    next();
  });

  router.post('/api/jobs/digest', async (_req, res) => {
    const now = new Date();
    const digest = await buildDigest(db, now);
    try {
      const status = await notifier.send(digestKey(now), formatDigest(digest));
      jobsLog.info('digest built', { delivery: status });
      res.json({ digest, status });
    } catch (err) {
      // The digest is computed; only delivery failed (e.g. Telegram timeout). Errors never carry the token.
      jobsLog.error('digest delivery failed', { error: err instanceof Error ? err.message : 'unknown' });
      res.status(502).json({ error: `digest built but delivery failed: ${err instanceof Error ? err.message : 'unknown'}` });
    }
  });

  router.post('/api/jobs/sweep', async (_req, res) => {
    const counts = await runSweep(db, queue, new Date());
    jobsLog.info('sweep done', { ...counts });
    res.json(counts);
  });

  return router;
}
