import { describe, expect, it } from 'vitest';
import { migrate, openPglite, type Db } from '../src/db/index.js';
import { insertCustomers, insertRuleVersions, insertTransactions } from '../src/db/repo.js';
import type { AlertCandidate, Severity, Transaction } from '../src/domain/types.js';
import { InProcessQueue } from '../src/pipeline/in-process.js';
import type { JobQueue } from '../src/pipeline/queue.js';
import { detectWorker } from '../src/pipeline/workers/detect.js';
import { registerWorkers } from '../src/pipeline/workers/index.js';
import { upsertAlert } from '../src/alerts/service.js';
import { DEFAULT_RULE_CONFIGS } from '../src/rules/config.js';
import { evaluateCustomer } from '../src/rules/engine.js';
import { generateDataset } from '../src/synthetic/generate.js';

async function freshDb(): Promise<Db> {
  const db = await openPglite();
  await migrate(db);
  return db;
}

describe('InProcessQueue', () => {
  it('writes one succeeded job_runs row on success', async () => {
    const db = await freshDb();
    const q = new InProcessQueue(db, { baseDelayMs: 1 });
    q.register('detect', async () => {});
    await q.enqueue('detect', {}, { key: 'k1' });
    await q.drain();
    const rows = await db.query(`SELECT status FROM job_runs WHERE queue = 'detect' AND job_key = 'k1'`);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe('succeeded');
    await db.close();
  });

  it('retries with backoff then succeeds', async () => {
    const db = await freshDb();
    const q = new InProcessQueue(db, { baseDelayMs: 1 });
    let calls = 0;
    q.register('detect', async () => {
      calls++;
      if (calls < 3) throw new Error('boom');
    });
    await q.enqueue('detect', {}, { key: 'k2' });
    await q.drain();
    const rows = await db.query<{ attempt: number; status: string }>(
      `SELECT attempt, status FROM job_runs WHERE queue = 'detect' AND job_key = 'k2' ORDER BY attempt`,
    );
    expect(rows.map((r) => [r.attempt, r.status])).toEqual([
      [1, 'failed'],
      [2, 'failed'],
      [3, 'succeeded'],
    ]);
    await db.close();
  });

  it('dead-letters an always-failing job after maxAttempts', async () => {
    const db = await freshDb();
    const q = new InProcessQueue(db, { baseDelayMs: 1, maxAttempts: 3 });
    q.register('detect', async () => {
      throw new Error('nope');
    });
    await q.enqueue('detect', {}, { key: 'k3' });
    await q.drain();
    const rows = await db.query<{ attempt: number; status: string }>(
      `SELECT attempt, status FROM job_runs WHERE queue = 'detect' AND job_key = 'k3' ORDER BY attempt`,
    );
    expect(rows).toHaveLength(3);
    expect(rows[0]!.status).toBe('failed');
    expect(rows[1]!.status).toBe('failed');
    expect(rows[2]!.status).toBe('dead_lettered');
    await db.close();
  });

  it('runs a job_key once even if enqueued again after success', async () => {
    const db = await freshDb();
    const q = new InProcessQueue(db, { baseDelayMs: 1 });
    let calls = 0;
    q.register('detect', async () => {
      calls++;
    });
    await q.enqueue('detect', {}, { key: 'k4' });
    await q.drain();
    await q.enqueue('detect', {}, { key: 'k4' });
    await q.drain();
    expect(calls).toBe(1);
    await db.close();
  });

  it('skips an unregistered queue without error, and does not persist it', async () => {
    const db = await freshDb();
    const q = new InProcessQueue(db, { baseDelayMs: 1 });
    await expect(q.enqueue('screen', {}, { key: 'k5' })).resolves.toBeUndefined();
    await q.drain();
    const runs = await db.query(`SELECT * FROM job_runs WHERE queue = 'screen'`);
    expect(runs).toHaveLength(0);
    const jobs = await db.query(`SELECT * FROM jobs WHERE queue = 'screen'`);
    expect(jobs).toHaveLength(0);
    await db.close();
  });

  it('persists a queued/running jobs row before enqueue() resolves, then marks it succeeded', async () => {
    const db = await freshDb();
    const q = new InProcessQueue(db, { baseDelayMs: 1 });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    q.register('detect', async () => {
      await gate; // held open so we can observe the row mid-flight
    });

    await q.enqueue('detect', { customerId: 'c1' }, { key: 'detect:c1' });
    const midFlight = await db.query<{ status: string }>(`SELECT status FROM jobs WHERE queue = 'detect' AND job_key = 'detect:c1'`);
    expect(midFlight).toHaveLength(1); // committed before enqueue() resolved, well before the worker finishes
    expect(['queued', 'running']).toContain(midFlight[0]!.status);

    release();
    await q.drain();
    const done = await db.query<{ status: string; attempts: number }>(`SELECT status, attempts FROM jobs WHERE queue = 'detect' AND job_key = 'detect:c1'`);
    expect(done[0]!.status).toBe('succeeded');
    expect(done[0]!.attempts).toBe(1);
    await db.close();
  });

  it('recover() re-schedules jobs left queued/running by a crashed process, and they complete', async () => {
    const db = await freshDb();
    // Simulate a crash: rows accepted (and one even started) but never finished, no in-memory state.
    await db.query(
      `INSERT INTO jobs (queue, job_key, payload, status) VALUES ($1,$2,$3,'queued'), ($4,$5,$6,'running')`,
      ['detect', 'detect:a', JSON.stringify({ customerId: 'a' }), 'detect', 'detect:b', JSON.stringify({ customerId: 'b' })],
    );

    const q = new InProcessQueue(db, { baseDelayMs: 1 });
    const seen: string[] = [];
    q.register('detect', async (payload: { customerId: string }) => {
      seen.push(payload.customerId);
    });

    const recovered = await q.recover();
    expect(recovered).toBe(2);
    await q.drain();

    expect(seen.sort()).toEqual(['a', 'b']);
    const rows = await db.query<{ job_key: string; status: string }>(`SELECT job_key, status FROM jobs ORDER BY job_key`);
    expect(rows).toEqual([
      { job_key: 'detect:a', status: 'succeeded' },
      { job_key: 'detect:b', status: 'succeeded' },
    ]);
    await db.close();
  });

  it('re-enqueuing a dead-lettered key is a retry: it runs again and succeeds', async () => {
    const db = await freshDb();
    const q = new InProcessQueue(db, { baseDelayMs: 1, maxAttempts: 1 });
    let calls = 0;
    q.register('detect', async () => {
      calls++;
      if (calls === 1) throw new Error('first try fails');
    });

    await q.enqueue('detect', {}, { key: 'k-dl' });
    await q.drain();
    const afterFirst = await db.query<{ status: string }>(`SELECT status FROM jobs WHERE queue = 'detect' AND job_key = 'k-dl'`);
    expect(afterFirst[0]!.status).toBe('dead_lettered');

    await q.enqueue('detect', {}, { key: 'k-dl' }); // explicit re-enqueue = retry
    await q.drain();
    expect(calls).toBe(2);
    const afterRetry = await db.query<{ status: string }>(`SELECT status FROM jobs WHERE queue = 'detect' AND job_key = 'k-dl'`);
    expect(afterRetry[0]!.status).toBe('succeeded');

    // job_runs numbering continues across the retry rather than restarting at 1.
    const runs = await db.query<{ attempt: number }>(`SELECT attempt FROM job_runs WHERE queue = 'detect' AND job_key = 'k-dl' ORDER BY attempt`);
    expect(runs.map((r) => r.attempt)).toEqual([1, 2]);
    await db.close();
  });
});

describe('upsertAlert', () => {
  function fakeQueue() {
    const calls: Array<{ queue: string; payload: unknown; key: string }> = [];
    const queue: JobQueue = {
      async enqueue(queue, payload, opts) {
        calls.push({ queue, payload, key: opts.key });
      },
    };
    return { queue, calls };
  }

  const tx = (id: string): Transaction => ({
    id,
    provider: 'replay',
    paymentKey: `pay-${id}`,
    customerId: 'c1',
    direction: 'in',
    counterpartyName: 'Someone',
    counterpartyAddress: '0xdef',
    amountMinor: 1_000_000,
    feeMinor: 1_000,
    currency: 'USDC',
    status: 'complete',
    occurredAt: '2026-01-01T00:00:00.000Z',
  });

  async function seed(db: Db) {
    await db.query(
      `INSERT INTO customers (id, name, segment, wallet_address, onboarding_risk, expected_monthly_volume_minor)
       VALUES ('c1','Test Customer','salaried','0xabc','low',1000000)`,
    );
    await db.query(
      `INSERT INTO rule_versions (id, rule_id, version, config, active, approved_by)
       VALUES ('velocity_spike@1','velocity_spike',1,'{}'::jsonb,true,'seed')`,
    );
    await insertTransactions(db, [tx('t1'), tx('t2')]);
  }

  function candidate(overrides: Partial<AlertCandidate> = {}): AlertCandidate {
    return {
      ruleId: 'velocity_spike',
      ruleVersion: 1,
      customerId: 'c1',
      severity: 'high',
      dedupeKey: 'velocity_spike:v1:c1:t1',
      transactionIds: ['t1'],
      summary: 'test alert',
      evidence: { volumeMinor: 100 },
      ...overrides,
    };
  }

  it('creates an alert, inserts alert_transactions, audits once, and enqueues investigate', async () => {
    const db = await freshDb();
    await seed(db);
    const { queue, calls } = fakeQueue();
    const now = new Date('2026-01-02T00:00:00.000Z');

    const result = await upsertAlert(db, queue, candidate(), now);
    expect(result.created).toBe(true);
    expect(result.attached).toEqual(['t1']);

    const alerts = await db.query<{ id: string; sla_due_at: Date }>('SELECT * FROM alerts WHERE id = $1', [result.alertId]);
    expect(alerts).toHaveLength(1);
    expect(new Date(alerts[0]!.sla_due_at).getTime()).toBe(now.getTime() + 24 * 3_600_000);

    const ats = await db.query('SELECT * FROM alert_transactions WHERE alert_id = $1', [result.alertId]);
    expect(ats).toHaveLength(1);

    const audits = await db.query<{ action: string }>('SELECT action FROM audit_events WHERE entity_id = $1', [result.alertId]);
    expect(audits).toHaveLength(1);
    expect(audits[0]!.action).toBe('alert_created');

    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual({ queue: 'investigate', payload: { alertId: result.alertId }, key: `investigate:${result.alertId}` });
    expect(calls[1]!.queue).toBe('score'); // a new alert also triggers a risk recompute
    expect(calls[1]!.payload).toEqual({ customerId: 'c1' });
    await db.close();
  });

  it('does nothing on an exact repeat: no new row, no audit, no enqueue', async () => {
    const db = await freshDb();
    await seed(db);
    const now = new Date('2026-01-02T00:00:00.000Z');
    const first = await upsertAlert(db, fakeQueue().queue, candidate(), now);

    const { queue, calls } = fakeQueue();
    const second = await upsertAlert(db, queue, candidate(), now);

    expect(second.created).toBe(false);
    expect(second.attached).toEqual([]);
    expect(second.alertId).toBe(first.alertId);
    const audits = await db.query('SELECT * FROM audit_events WHERE entity_id = $1', [first.alertId]);
    expect(audits).toHaveLength(1);
    expect(calls).toHaveLength(0);
    await db.close();
  });

  it('attaches a new transaction id to an existing alert and audits the attach', async () => {
    const db = await freshDb();
    await seed(db);
    const now = new Date('2026-01-02T00:00:00.000Z');
    const first = await upsertAlert(db, fakeQueue().queue, candidate(), now);

    const { queue, calls } = fakeQueue();
    const second = await upsertAlert(db, queue, candidate({ transactionIds: ['t1', 't2'] }), now);

    expect(second.created).toBe(false);
    expect(second.alertId).toBe(first.alertId);
    expect(second.attached).toEqual(['t2']);

    const audits = await db.query<{ action: string }>('SELECT action FROM audit_events WHERE entity_id = $1 ORDER BY id', [first.alertId]);
    expect(audits.map((a) => a.action)).toEqual(['alert_created', 'alert_transactions_attached']);
    expect(calls).toHaveLength(1); // investigate only enqueued on creation; score enqueued on attach too
    expect(calls[0]!.queue).toBe('score');
    await db.close();
  });

  it.each<[Severity, number]>([
    ['high', 24],
    ['medium', 48],
    ['low', 72],
  ])('sets sla_due_at for %s severity to +%ih', async (severity, hours) => {
    const db = await freshDb();
    await seed(db);
    const now = new Date('2026-03-01T00:00:00.000Z');
    const result = await upsertAlert(db, fakeQueue().queue, candidate({ severity, dedupeKey: `k-${severity}` }), now);
    const rows = await db.query<{ sla_due_at: Date }>('SELECT sla_due_at FROM alerts WHERE id = $1', [result.alertId]);
    expect(new Date(rows[0]!.sla_due_at).getTime()).toBe(now.getTime() + hours * 3_600_000);
    await db.close();
  });
});

describe('detectWorker end-to-end', () => {
  it('persists alerts matching evaluateCustomer for planted customers; throws with no active rule versions', async () => {
    const dataset = generateDataset();
    // Payroll false positive (auto_clear demo), velocity false positive, and structuring.
    const targetIds = ['cus_043', 'cus_034', 'cus_046'];
    const customers = dataset.customers.filter((c) => targetIds.includes(c.id));
    expect(customers).toHaveLength(targetIds.length);
    const transactionsByCustomer = new Map(targetIds.map((id) => [id, dataset.transactions.filter((t) => t.customerId === id)]));

    const db = await freshDb();
    await insertCustomers(db, customers);
    await insertTransactions(db, targetIds.flatMap((id) => transactionsByCustomer.get(id)!));

    const q = new InProcessQueue(db, { baseDelayMs: 1 });
    registerWorkers(q);

    // No active rule_versions yet: detect must throw rather than silently use defaults.
    await expect(detectWorker({ customerId: 'cus_043' }, { db, queue: q })).rejects.toThrow();

    await insertRuleVersions(db, DEFAULT_RULE_CONFIGS, 'seed');

    for (const id of targetIds) {
      await q.enqueue('detect', { customerId: id }, { key: `detect:${id}` });
    }
    await q.drain();

    const persisted = await db.query<{ dedupe_key: string }>('SELECT dedupe_key FROM alerts ORDER BY dedupe_key');
    const expectedKeys = targetIds
      .flatMap((id) => evaluateCustomer(customers.find((c) => c.id === id)!, transactionsByCustomer.get(id)!, DEFAULT_RULE_CONFIGS).map((c) => c.dedupeKey))
      .sort();

    expect(persisted.map((r) => r.dedupe_key).sort()).toEqual(expectedKeys);
    expect(expectedKeys.length).toBeGreaterThan(0); // sanity: the planted scenarios actually fire

    const failedRuns = await db.query(`SELECT * FROM job_runs WHERE queue = 'detect' AND status != 'succeeded'`);
    expect(failedRuns).toHaveLength(0); // the earlier direct call isn't run through the queue
    await db.close();
  });
});
