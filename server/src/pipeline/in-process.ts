// Dev/test JobQueue: durable (survives a crash), runs jobs serially in process (PGlite is
// single-connection), persists every attempt to job_runs, retries with exponential backoff,
// dead-letters after maxAttempts. The `jobs` table (002_jobs.sql) is the source of truth for
// "has this job been accepted / is it done" and is what recover() replays after a restart.
import type { Db } from '../db/index.js';
import { logger } from '../lib/log.js';
import type { JobQueue, QueueName, Worker, WorkerContext } from './queue.js';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class InProcessQueue implements JobQueue {
  readonly db: Db;
  private readonly maxAttempts: number;
  private readonly baseDelayMs: number;
  private readonly logger: Pick<Console, 'log' | 'error'>;
  private readonly workers = new Map<QueueName, Worker>();
  private readonly warnedNoWorker = new Set<QueueName>();
  /** (queue:jobKey) currently scheduled on `chain` in this process; guards against scheduling the
   *  same job twice (e.g. a redelivered event racing recover() for the same key). */
  private readonly scheduled = new Set<string>();
  private chain: Promise<void> = Promise.resolve();
  private pending = 0;
  private idleWaiters: Array<() => void> = [];

  /** Queues whose every job start/finish is logged ('*' = all). Failures and dead-letters are always logged. */
  private readonly verboseQueues: Set<string>;

  constructor(
    db: Db,
    opts: { maxAttempts?: number; baseDelayMs?: number; logger?: Pick<Console, 'log' | 'error'>; verboseQueues?: string[] } = {},
  ) {
    this.db = db;
    this.maxAttempts = opts.maxAttempts ?? 5;
    this.baseDelayMs = opts.baseDelayMs ?? 500;
    const L = logger('queue');
    this.logger = opts.logger ?? { log: (m: string) => L.info(m), error: (m: string) => L.error(m) };
    this.verboseQueues = new Set(opts.verboseQueues ?? []);
  }

  register(queue: QueueName, worker: Worker): void {
    this.workers.set(queue, worker);
  }

  async enqueue(queue: QueueName, payload: unknown, opts: { key: string }): Promise<void> {
    const worker = this.workers.get(queue);
    if (!worker) {
      if (!this.warnedNoWorker.has(queue)) {
        this.warnedNoWorker.add(queue);
        this.logger.log(`no worker registered for queue=${queue}; job skipped`);
      }
      return; // never persisted: nothing would ever pick it up
    }

    const scheduledKey = `${queue}:${opts.key}`;
    if (this.scheduled.has(scheduledKey)) return; // already running/queued in this process

    // Durability point: this INSERT is committed before enqueue() resolves, so a crash right
    // after this returns still leaves a 'queued' row for recover() to pick up.
    const inserted = await this.db.query<{ status: string }>(
      `INSERT INTO jobs (queue, job_key, payload, status) VALUES ($1, $2, $3, 'queued')
       ON CONFLICT (queue, job_key) DO NOTHING
       RETURNING status`,
      [queue, opts.key, JSON.stringify(payload)],
    );

    let runNow = inserted.length > 0;
    if (!runNow) {
      const existing = await this.db.query<{ status: string }>(
        `SELECT status FROM jobs WHERE queue = $1 AND job_key = $2`,
        [queue, opts.key],
      );
      if (existing[0]?.status === 'dead_lettered') {
        // Explicit re-enqueue of a dead-lettered key is a retry: reopen it.
        await this.db.query(`UPDATE jobs SET status = 'queued', updated_at = now() WHERE queue = $1 AND job_key = $2`, [queue, opts.key]);
        runNow = true;
      }
      // succeeded / queued / running: already done, or already scheduled elsewhere -> skip.
    }
    if (!runNow) return;

    this.scheduleRun(queue, worker, opts.key, payload);
  }

  private scheduleRun(queue: QueueName, worker: Worker, jobKey: string, payload: unknown): void {
    const scheduledKey = `${queue}:${jobKey}`;
    this.scheduled.add(scheduledKey);
    this.pending++;
    // Fire-and-forget: scheduled on the serial chain, caller is not blocked on completion.
    this.chain = this.chain.then(() => this.run(queue, worker, jobKey, payload)).finally(() => {
      this.scheduled.delete(scheduledKey);
      this.settle();
    });
  }

  private settle(): void {
    this.pending--;
    if (this.pending === 0) {
      const waiters = this.idleWaiters;
      this.idleWaiters = [];
      waiters.forEach((resolve) => resolve());
    }
  }

  private async run(queue: QueueName, worker: Worker, key: string, payload: unknown): Promise<void> {
    const maxRow = await this.db.query<{ max: number | null }>(
      `SELECT MAX(attempt) AS max FROM job_runs WHERE queue = $1 AND job_key = $2`,
      [queue, key],
    );
    let attempt = (maxRow[0]?.max ?? 0) + 1; // continue numbering (UNIQUE(queue, job_key, attempt))
    const ctx: WorkerContext = { db: this.db, queue: this };

    await this.db.query(`UPDATE jobs SET status = 'running', updated_at = now() WHERE queue = $1 AND job_key = $2`, [queue, key]);

    for (let tries = 1; ; tries++) {
      await this.db.query(`INSERT INTO job_runs (queue, job_key, attempt, status) VALUES ($1, $2, $3, 'running')`, [queue, key, attempt]);
      const started = Date.now();
      const verbose = this.verboseQueues.has(queue) || this.verboseQueues.has('*');
      if (verbose) this.logger.log(`${queue} start key=${key} attempt=${tries}`);
      try {
        await worker(payload, ctx);
        if (verbose) this.logger.log(`${queue} ok key=${key} took=${((Date.now() - started) / 1000).toFixed(1)}s`);
        await this.db.query(
          `UPDATE job_runs SET status = 'succeeded', finished_at = now() WHERE queue = $1 AND job_key = $2 AND attempt = $3`,
          [queue, key, attempt],
        );
        await this.db.query(
          `UPDATE jobs SET status = 'succeeded', attempts = $1, updated_at = now() WHERE queue = $2 AND job_key = $3`,
          [attempt, queue, key],
        );
        return;
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        const dead = tries >= this.maxAttempts;
        if (!dead) this.logger.log(`${queue} failed key=${key} attempt=${tries}/${this.maxAttempts} retry_in=${(this.baseDelayMs * 2 ** (tries - 1)) / 1000}s error="${message.slice(0, 160)}"`);
        await this.db.query(
          `UPDATE job_runs SET status = $1, error = $2, finished_at = now() WHERE queue = $3 AND job_key = $4 AND attempt = $5`,
          [dead ? 'dead_lettered' : 'failed', message, queue, key, attempt],
        );
        await this.db.query(
          `UPDATE jobs SET status = $1, attempts = $2, last_error = $3, updated_at = now() WHERE queue = $4 AND job_key = $5`,
          [dead ? 'dead_lettered' : 'running', attempt, message, queue, key],
        );
        if (dead) {
          this.logger.error(`${queue} DEAD-LETTERED key=${key} attempts=${tries} error="${message.slice(0, 200)}" (alert stays open; retry from the Pipeline page)`);
          return;
        }
        await sleep(this.baseDelayMs * 2 ** (tries - 1));
        attempt++;
      }
    }
  }

  /**
   * Re-schedules every job left 'queued' or 'running' by a previous process. Call once at
   * startup, after register()-ing every worker. Returns how many were (re)scheduled.
   * shortcut: assumes one process owns this DB (true for PGlite/dev and for a single Cloud Run
   * instance against Postgres); with >1 instance sharing Postgres, a 'running' row could be
   * genuinely in flight elsewhere and needs a lease/heartbeat before recovery. Cloud Tasks
   * replaces this whole queue in prod, where this doesn't apply.
   */
  async recover(): Promise<number> {
    const rows = await this.db.query<{ queue: QueueName; job_key: string; payload: unknown }>(
      `SELECT queue, job_key, payload FROM jobs WHERE status IN ('queued', 'running')`,
    );
    let count = 0;
    for (const row of rows) {
      const worker = this.workers.get(row.queue);
      if (!worker) {
        if (!this.warnedNoWorker.has(row.queue)) {
          this.warnedNoWorker.add(row.queue);
          this.logger.log(`no worker registered for queue=${row.queue}; job skipped`);
        }
        continue;
      }
      const scheduledKey = `${row.queue}:${row.job_key}`;
      if (this.scheduled.has(scheduledKey)) continue;
      this.scheduleRun(row.queue, worker, row.job_key, row.payload);
      count++;
    }
    return count;
  }

  /** Resolves once the queue is idle, including retries and jobs enqueued by jobs. */
  async drain(): Promise<void> {
    while (this.pending > 0) {
      await new Promise<void>((resolve) => this.idleWaiters.push(resolve));
    }
  }
}
