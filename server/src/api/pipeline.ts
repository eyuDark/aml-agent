// Pipeline observability + manual retry. Unauthenticated by design (single officer; see README).
import { Router } from 'express';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import type { JobQueue, QueueName } from '../pipeline/queue.js';
import type { ApiError, PipelineHealth } from './contract.js';

const QUEUE_STATUSES = ['queued', 'running', 'succeeded', 'dead_lettered'] as const;

const RetryRequestSchema = z.object({
  queue: z.string().min(1),
  jobKey: z.string().min(1),
});

export function createPipelineRouter(db: Db, queue: JobQueue): Router {
  const router = Router();

  router.get('/api/pipeline/health', async (_req, res) => {
    const jobRows = await db.query<{ queue: string; status: (typeof QUEUE_STATUSES)[number]; n: number }>(
      'SELECT queue, status, count(*)::int AS n FROM jobs GROUP BY queue, status',
    );
    const byQueue = new Map<string, PipelineHealth['queues'][number]>();
    for (const row of jobRows) {
      const entry = byQueue.get(row.queue) ?? { queue: row.queue, queued: 0, running: 0, succeeded: 0, deadLettered: 0 };
      if (row.status === 'dead_lettered') entry.deadLettered = row.n;
      else entry[row.status] = row.n;
      byQueue.set(row.queue, entry);
    }

    const deadRows = await db.query<{ queue: string; job_key: string; attempts: number; last_error: string | null; updated_at: Date | string }>(
      `SELECT queue, job_key, attempts, last_error, updated_at FROM jobs WHERE status = 'dead_lettered' ORDER BY updated_at DESC LIMIT 50`,
    );

    const webhookRows = await db.query<{ processing_status: 'received' | 'processed' | 'ignored' | 'failed'; n: number }>(
      'SELECT processing_status, count(*)::int AS n FROM webhook_events GROUP BY processing_status',
    );
    const webhooks = { received: 0, processed: 0, ignored: 0, failed: 0 };
    for (const row of webhookRows) webhooks[row.processing_status] = row.n;

    const health: PipelineHealth = {
      queues: [...byQueue.values()],
      deadLettered: deadRows.map((r) => ({
        queue: r.queue,
        jobKey: r.job_key,
        attempts: r.attempts,
        lastError: r.last_error,
        updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : new Date(r.updated_at).toISOString(),
      })),
      webhooks,
    };
    res.json(health);
  });

  router.post('/api/pipeline/retry', async (req, res) => {
    const parsed = RetryRequestSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'invalid request body' } satisfies ApiError);
    const { queue: queueName, jobKey } = parsed.data;

    const rows = await db.query<{ status: string; payload: unknown }>('SELECT status, payload FROM jobs WHERE queue = $1 AND job_key = $2', [
      queueName,
      jobKey,
    ]);
    const row = rows[0];
    if (!row) return res.status(404).json({ error: 'job not found' } satisfies ApiError);
    if (row.status !== 'dead_lettered') {
      return res.status(409).json({ error: `job status is '${row.status}', not dead_lettered` } satisfies ApiError);
    }

    // enqueue() on an existing dead_lettered (queue, job_key) row reopens it to 'queued' and runs
    // it again — see InProcessQueue.enqueue().
    await queue.enqueue(queueName as QueueName, row.payload, { key: jobKey });
    res.json({ ok: true });
  });

  return router;
}
