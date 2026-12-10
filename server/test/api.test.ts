import { describe, expect, it } from 'vitest';
import { migrate, openPglite, type Db } from '../src/db/index.js';
import type { JobQueue, QueueName } from '../src/pipeline/queue.js';
import { createApp } from '../src/api/app.js';
import type { AlertDetail, AlertListItem, PipelineHealth } from '../src/api/contract.js';

async function freshDb(): Promise<Db> {
  const db = await openPglite();
  await migrate(db);
  return db;
}

function fakeQueue(): JobQueue & { calls: { queue: QueueName; payload: unknown; key: string }[] } {
  const calls: { queue: QueueName; payload: unknown; key: string }[] = [];
  return {
    calls,
    async enqueue(queue, payload, opts) {
      calls.push({ queue, payload, key: opts.key });
    },
  };
}

function appFor(db: Db, queue: JobQueue) {
  return createApp({
    db,
    queue,
    circle: { getPublicKey: async () => { throw new Error('not used'); }, usdcTokenIds: new Set(), environment: 'test' },
  });
}

async function listen(db: Db, queue: JobQueue) {
  const server = appFor(db, queue).listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const { port } = server.address() as { port: number };
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

async function seedCustomer(db: Db, id = 'cus_1', employer: string | null = 'Acme'): Promise<void> {
  await db.query(
    `INSERT INTO customers (id, name, segment, wallet_address, onboarding_risk, expected_monthly_volume_minor, employer_name)
     VALUES ($1, $2, 'salaried', $3, 'low', 1000000, $4)`,
    [id, `Customer ${id}`, `0x${id}`, employer],
  );
}

async function seedRuleVersion(db: Db, id: string): Promise<void> {
  const [ruleId] = id.split('@');
  await db.query(`INSERT INTO rule_versions (id, rule_id, version, config, active, approved_by) VALUES ($1, $2, 1, '{}'::jsonb, true, 'seed')`, [
    id,
    ruleId,
  ]);
}

async function seedTransaction(db: Db, id: string, customerId: string, counterpartyName = 'Someone'): Promise<void> {
  await db.query(
    `INSERT INTO transactions (id, provider, payment_key, customer_id, direction, counterparty_name, counterparty_address,
       amount_minor, fee_minor, currency, status, status_rank, occurred_at)
     VALUES ($1, 'replay', $1, $2, 'in', $3, '0xcp', 5000000, 0, 'USDC', 'complete', 6, now())`,
    [id, customerId, counterpartyName],
  );
}

async function seedAlert(
  db: Db,
  opts: { id: string; customerId: string; ruleVersionId: string; severity: 'low' | 'medium' | 'high'; status: string; txIds?: string[] },
): Promise<void> {
  await db.query(
    `INSERT INTO alerts (id, dedupe_key, customer_id, rule_version_id, severity, status, summary, evidence, sla_due_at)
     VALUES ($1, $1, $2, $3, $4, $5, 'test alert', '{"k":1}'::jsonb, now() + interval '1 day')`,
    [opts.id, opts.customerId, opts.ruleVersionId, opts.severity, opts.status],
  );
  for (const txId of opts.txIds ?? []) {
    await db.query('INSERT INTO alert_transactions (alert_id, transaction_id) VALUES ($1, $2)', [opts.id, txId]);
  }
}

describe('GET /api/alerts', () => {
  it('sorts by priority desc (no risk score yet -> severity only) and applies status/rule/severity filters', async () => {
    const db = await freshDb();
    await seedCustomer(db);
    await seedRuleVersion(db, 'velocity_spike@1');
    await seedRuleVersion(db, 'structuring@1');
    await seedAlert(db, { id: 'alt_high', customerId: 'cus_1', ruleVersionId: 'velocity_spike@1', severity: 'high', status: 'open' });
    await seedAlert(db, { id: 'alt_med', customerId: 'cus_1', ruleVersionId: 'structuring@1', severity: 'medium', status: 'open' });
    await seedAlert(db, { id: 'alt_cleared', customerId: 'cus_1', ruleVersionId: 'velocity_spike@1', severity: 'low', status: 'cleared' });

    const { server, baseUrl } = await listen(db, fakeQueue());

    const defaultRes = await fetch(`${baseUrl}/api/alerts`);
    const defaultList = (await defaultRes.json()) as AlertListItem[];
    expect(defaultList.map((a) => a.id)).toEqual(['alt_high', 'alt_med']); // cleared excluded, high before medium

    const clearedRes = await fetch(`${baseUrl}/api/alerts?status=cleared`);
    expect((await clearedRes.json() as AlertListItem[]).map((a) => a.id)).toEqual(['alt_cleared']);

    const ruleRes = await fetch(`${baseUrl}/api/alerts?rule=structuring`);
    expect((await ruleRes.json() as AlertListItem[]).map((a) => a.id)).toEqual(['alt_med']);

    const sevRes = await fetch(`${baseUrl}/api/alerts?severity=medium`);
    expect((await sevRes.json() as AlertListItem[]).map((a) => a.id)).toEqual(['alt_med']);

    await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.close();
  });
});

describe('GET /api/alerts/:id', () => {
  it('returns the full detail shape: customer, case with sibling alerts, transactions, timeline', async () => {
    const db = await freshDb();
    await seedCustomer(db);
    await seedRuleVersion(db, 'velocity_spike@1');
    await seedTransaction(db, 'tx_1', 'cus_1');
    await seedAlert(db, { id: 'alt_1', customerId: 'cus_1', ruleVersionId: 'velocity_spike@1', severity: 'high', status: 'open', txIds: ['tx_1'] });
    await db.query(`INSERT INTO cases (id, disposition) VALUES ('case_1', 'pending')`);
    await db.query(`INSERT INTO case_alerts (case_id, alert_id) VALUES ('case_1', 'alt_1')`);
    await db.query(
      `INSERT INTO audit_events (entity, entity_id, actor, action, details) VALUES ('alert', 'alt_1', 'agent', 'alert_created', '{}'::jsonb)`,
    );

    const { server, baseUrl } = await listen(db, fakeQueue());
    const res = await fetch(`${baseUrl}/api/alerts/alt_1`);
    expect(res.status).toBe(200);
    const detail = (await res.json()) as AlertDetail;
    expect(detail.alert.id).toBe('alt_1');
    expect(detail.alert.evidence).toEqual({ k: 1 });
    expect(detail.customer.id).toBe('cus_1');
    expect(detail.case?.id).toBe('case_1');
    expect(detail.case?.alerts.map((a) => a.id)).toEqual(['alt_1']);
    expect(detail.transactions.map((t) => t.id)).toEqual(['tx_1']);
    expect(detail.timeline.some((e) => e.action === 'alert_created')).toBe(true);
    expect(detail.analysis).toBeNull();
    expect(detail.screening).toEqual([]);

    const missing = await fetch(`${baseUrl}/api/alerts/nope`);
    expect(missing.status).toBe(404);

    await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.close();
  });
});

describe('POST /api/alerts/:id/decision', () => {
  async function setup() {
    const db = await freshDb();
    await seedCustomer(db);
    await seedRuleVersion(db, 'velocity_spike@1');
    await seedRuleVersion(db, 'structuring@1');
    await seedAlert(db, { id: 'alt_open', customerId: 'cus_1', ruleVersionId: 'velocity_spike@1', severity: 'high', status: 'open' });
    await seedAlert(db, { id: 'alt_done', customerId: 'cus_1', ruleVersionId: 'structuring@1', severity: 'medium', status: 'cleared' });
    await db.query(`INSERT INTO cases (id, disposition) VALUES ('case_1', 'escalated')`);
    await db.query(`INSERT INTO case_alerts (case_id, alert_id) VALUES ('case_1', 'alt_open'), ('case_1', 'alt_done')`);
    const queue = fakeQueue();
    const { server, baseUrl } = await listen(db, queue);
    return { db, server, baseUrl };
  }

  it('rejects a note under 5 chars with 400', async () => {
    const { db, server, baseUrl } = await setup();
    const res = await fetch(`${baseUrl}/api/alerts/alt_open/decision`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'clear', note: 'hi' }),
    });
    expect(res.status).toBe(400);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.close();
  });

  it('clear: alert cleared, audit row written, case cleared once it was the last open alert', async () => {
    const { db, server, baseUrl } = await setup();
    const res = await fetch(`${baseUrl}/api/alerts/alt_open/decision`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'clear', note: 'reviewed, looks fine' }),
    });
    expect(res.status).toBe(200);

    const alert = (await db.query<{ status: string }>('SELECT status FROM alerts WHERE id = $1', ['alt_open']))[0]!;
    expect(alert.status).toBe('cleared');
    const audits = await db.query<{ action: string }>(`SELECT action FROM audit_events WHERE entity_id = 'alt_open' AND actor = 'officer'`);
    expect(audits.map((a) => a.action)).toEqual(['officer_clear']);
    const caseRow = (await db.query<{ disposition: string; decided_by: string | null }>('SELECT disposition, decided_by FROM cases WHERE id = $1', [
      'case_1',
    ]))[0]!;
    expect(caseRow.disposition).toBe('cleared');
    expect(caseRow.decided_by).toBe('officer');

    await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.close();
  });

  it('illegal transition (clear an already-cleared alert) is rejected with 409', async () => {
    const { db, server, baseUrl } = await setup();
    const res = await fetch(`${baseUrl}/api/alerts/alt_done/decision`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'clear', note: 'already cleared' }),
    });
    expect(res.status).toBe(409);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.close();
  });

  it('reopen: alert back to open, case back to pending with decided_by/at cleared', async () => {
    const { db, server, baseUrl } = await setup();
    await db.query(`UPDATE alerts SET status = 'escalated' WHERE id = 'alt_open'`);
    await db.query(`UPDATE cases SET decided_by = 'officer', decided_at = now() WHERE id = 'case_1'`);

    const res = await fetch(`${baseUrl}/api/alerts/alt_open/decision`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'reopen', note: 'needs another look' }),
    });
    expect(res.status).toBe(200);
    const alert = (await db.query<{ status: string }>('SELECT status FROM alerts WHERE id = $1', ['alt_open']))[0]!;
    expect(alert.status).toBe('open');
    const caseRow = (await db.query<{ disposition: string; decided_by: string | null; decided_at: string | null }>(
      'SELECT disposition, decided_by, decided_at FROM cases WHERE id = $1',
      ['case_1'],
    ))[0]!;
    expect(caseRow.disposition).toBe('pending');
    expect(caseRow.decided_by).toBeNull();
    expect(caseRow.decided_at).toBeNull();

    await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.close();
  });
});

describe('PATCH /api/cases/:id/sar', () => {
  async function setupCase(disposition = 'escalated') {
    const db = await freshDb();
    await seedCustomer(db);
    await db.query('INSERT INTO cases (id, disposition) VALUES ($1, $2)', ['case_1', disposition]);
    const { server, baseUrl } = await listen(db, fakeQueue());
    return { db, server, baseUrl };
  }

  it('edits the draft while escalated, then approves with a note; both audited', async () => {
    const { db, server, baseUrl } = await setupCase();
    const editRes = await fetch(`${baseUrl}/api/cases/case_1/sar`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sarDraft: 'draft text' }),
    });
    expect(editRes.status).toBe(200);
    expect((await db.query<{ sar_draft: string }>('SELECT sar_draft FROM cases WHERE id = $1', ['case_1']))[0]!.sar_draft).toBe('draft text');

    const approveRes = await fetch(`${baseUrl}/api/cases/case_1/sar`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'approve', note: 'looks complete' }),
    });
    expect(approveRes.status).toBe(200);
    const caseRow = (await db.query<{ disposition: string }>('SELECT disposition FROM cases WHERE id = $1', ['case_1']))[0]!;
    expect(caseRow.disposition).toBe('sar_approved');

    const audits = await db.query<{ action: string }>(`SELECT action FROM audit_events WHERE entity_id = 'case_1' ORDER BY id`);
    expect(audits.map((a) => a.action)).toEqual(['sar_edited', 'sar_approved']);

    await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.close();
  });

  it('rejects with a note and audits sar_rejected', async () => {
    const { db, server, baseUrl } = await setupCase();
    const res = await fetch(`${baseUrl}/api/cases/case_1/sar`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'reject', note: 'insufficient evidence' }),
    });
    expect(res.status).toBe(200);
    expect((await db.query<{ disposition: string }>('SELECT disposition FROM cases WHERE id = $1', ['case_1']))[0]!.disposition).toBe('sar_rejected');
    const audits = await db.query<{ action: string }>(`SELECT action FROM audit_events WHERE entity_id = 'case_1'`);
    expect(audits.map((a) => a.action)).toEqual(['sar_rejected']);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.close();
  });

  it('rejects editing the draft when the case is not escalated (409) and approving without a note (400)', async () => {
    const { db, server, baseUrl } = await setupCase('pending');
    const editRes = await fetch(`${baseUrl}/api/cases/case_1/sar`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sarDraft: 'draft text' }),
    });
    expect(editRes.status).toBe(409);

    const noNoteRes = await fetch(`${baseUrl}/api/cases/case_1/sar`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'approve' }),
    });
    expect(noNoteRes.status).toBe(400);

    await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.close();
  });
});

describe('pipeline health + retry', () => {
  async function setup() {
    const db = await freshDb();
    await db.query(
      `INSERT INTO jobs (queue, job_key, payload, status, attempts, last_error) VALUES
         ('detect', 'k1', '{}'::jsonb, 'queued', 0, NULL),
         ('detect', 'k2', '{}'::jsonb, 'succeeded', 1, NULL),
         ('screen', 'k3', '{"customerId":"cus_1"}'::jsonb, 'dead_lettered', 5, 'boom')`,
    );
    await db.query(
      `INSERT INTO webhook_events (provider, environment, delivery_id, event_type, signature_valid, payload, processing_status) VALUES
         ('circle', 'test', 'd1', 'transactions.inbound', true, '{}'::jsonb, 'processed'),
         ('circle', 'test', 'd2', 'transactions.inbound', true, '{}'::jsonb, 'failed')`,
    );
    const queue = fakeQueue();
    const { server, baseUrl } = await listen(db, queue);
    return { db, server, baseUrl, queue };
  }

  it('GET /api/pipeline/health reports per-queue counts and dead-lettered jobs and webhook counts', async () => {
    const { db, server, baseUrl } = await setup();
    const res = await fetch(`${baseUrl}/api/pipeline/health`);
    const health = (await res.json()) as PipelineHealth;
    const detectQ = health.queues.find((q) => q.queue === 'detect')!;
    expect(detectQ).toEqual({ queue: 'detect', queued: 1, running: 0, succeeded: 1, deadLettered: 0 });
    const screenQ = health.queues.find((q) => q.queue === 'screen')!;
    expect(screenQ.deadLettered).toBe(1);
    expect(health.deadLettered).toEqual([
      expect.objectContaining({ queue: 'screen', jobKey: 'k3', attempts: 5, lastError: 'boom' }),
    ]);
    expect(health.webhooks).toEqual({ received: 0, processed: 1, ignored: 0, failed: 1 });
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.close();
  });

  it('POST /api/pipeline/retry re-enqueues a dead-lettered job; 404/409 otherwise', async () => {
    const { db, server, baseUrl, queue } = await setup();
    const res = await fetch(`${baseUrl}/api/pipeline/retry`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ queue: 'screen', jobKey: 'k3' }),
    });
    expect(res.status).toBe(200);
    expect(queue.calls).toEqual([{ queue: 'screen', payload: { customerId: 'cus_1' }, key: 'k3' }]);

    const notFound = await fetch(`${baseUrl}/api/pipeline/retry`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ queue: 'screen', jobKey: 'nope' }),
    });
    expect(notFound.status).toBe(404);

    const notDead = await fetch(`${baseUrl}/api/pipeline/retry`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ queue: 'detect', jobKey: 'k1' }),
    });
    expect(notDead.status).toBe(409);

    await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.close();
  });
});
