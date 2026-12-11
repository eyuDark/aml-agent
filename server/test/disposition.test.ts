import { describe, expect, it } from 'vitest';
import { migrate, openPglite, type Db } from '../src/db/index.js';
import { insertCustomers, insertTransactions } from '../src/db/repo.js';
import { seedDatabase } from '../src/db/seed.js';
import { generateDataset } from '../src/synthetic/generate.js';
import { evaluateCustomer } from '../src/rules/engine.js';
import { DEFAULT_RULE_CONFIGS } from '../src/rules/config.js';
import { payrollPolicy } from '../src/disposition/payroll.js';
import { decide, makeInvestigateWorker } from '../src/pipeline/workers/investigate.js';
import { assignCase } from '../src/disposition/cases.js';
import { InProcessQueue } from '../src/pipeline/in-process.js';
import { registerWorkers } from '../src/pipeline/workers/index.js';
import { FakeInvestigator } from '../src/ai/fake.js';
import type { AiAnalysis, Investigator } from '../src/ai/types.js';
import { replayTransactions } from '../src/ingest/replay.js';
import type { Customer, Transaction } from '../src/domain/types.js';

async function freshDb(): Promise<Db> {
  const db = await openPglite();
  await migrate(db);
  return db;
}

function customer(id: string): Customer {
  return {
    id,
    name: 'Test Customer',
    segment: 'salaried',
    walletAddress: `0x${id.padEnd(40, '0')}`,
    onboardingRisk: 'low',
    expectedMonthlyVolumeMinor: 1_000_000,
    createdAt: '2026-01-01T00:00:00.000Z',
  };
}

function tx(id: string, customerId: string): Transaction {
  return {
    id,
    provider: 'replay',
    paymentKey: `pay-${id}`,
    customerId,
    direction: 'in',
    counterpartyName: 'Someone',
    counterpartyAddress: '0xabc',
    amountMinor: 500_000,
    feeMinor: 0,
    currency: 'USDC',
    status: 'complete',
    occurredAt: '2026-01-02T00:00:00.000Z',
  };
}

const ds = generateDataset();

describe('payrollPolicy', () => {
  // Each payroll customer fires two velocity_spike alerts (monthly paydays, ~31 days apart):
  // the strict policy evaluates every alert in a case independently, so each alert is tested on
  // its own here. assignCase (grouped on transaction time) never puts these two in one case
  // anyway - they're too far apart - so this also matches what the real case grouping sees.
  it.each(['cus_043', 'cus_044', 'cus_045'])('is met for the later payday alert (>=2 priors) for %s', (id) => {
    const customer = ds.customers.find((c) => c.id === id)!;
    const history = ds.transactions.filter((t) => t.customerId === id);
    const velocityAlerts = evaluateCustomer(customer, history, DEFAULT_RULE_CONFIGS).filter((c) => c.ruleId === 'velocity_spike');
    expect(velocityAlerts.length).toBeGreaterThanOrEqual(2); // sanity: two monthly spikes actually fire
    const later = velocityAlerts[velocityAlerts.length - 1]!;
    const result = payrollPolicy({
      alerts: [{ ruleId: later.ruleId, transactionIds: later.transactionIds }],
      customer,
      history,
      otherOpenAlertCount: 0,
      screeningClear: true,
      inSuspectedCluster: false,
    });
    expect(result.met).toBe(true);
    expect(result.reasons).toEqual([]);
  });

  it.each(['cus_043', 'cus_044', 'cus_045'])('is not met for the earlier payday alert (<2 priors) for %s', (id) => {
    const customer = ds.customers.find((c) => c.id === id)!;
    const history = ds.transactions.filter((t) => t.customerId === id);
    const velocityAlerts = evaluateCustomer(customer, history, DEFAULT_RULE_CONFIGS).filter((c) => c.ruleId === 'velocity_spike');
    const earlier = velocityAlerts[0]!;
    const result = payrollPolicy({
      alerts: [{ ruleId: earlier.ruleId, transactionIds: earlier.transactionIds }],
      customer,
      history,
      otherOpenAlertCount: 0,
      screeningClear: true,
      inSuspectedCluster: false,
    });
    expect(result.met).toBe(false);
  });

  it.each(['cus_043', 'cus_044', 'cus_045'])('is not met when both payday alerts are bundled into one case (strict: every alert must qualify)', (id) => {
    const customer = ds.customers.find((c) => c.id === id)!;
    const history = ds.transactions.filter((t) => t.customerId === id);
    const alerts = evaluateCustomer(customer, history, DEFAULT_RULE_CONFIGS)
      .filter((c) => c.ruleId === 'velocity_spike')
      .map((c) => ({ ruleId: c.ruleId, transactionIds: c.transactionIds }));
    const result = payrollPolicy({ alerts, customer, history, otherOpenAlertCount: 0, screeningClear: true, inSuspectedCluster: false });
    expect(result.met).toBe(false); // the earlier alert alone fails, so the bundled case fails too
  });

  it('is not met for the merchant false positive (cus_034, no employer)', () => {
    const customer = ds.customers.find((c) => c.id === 'cus_034')!;
    const history = ds.transactions.filter((t) => t.customerId === 'cus_034');
    const alerts = evaluateCustomer(customer, history, DEFAULT_RULE_CONFIGS)
      .filter((c) => c.ruleId === 'velocity_spike')
      .map((c) => ({ ruleId: c.ruleId, transactionIds: c.transactionIds }));
    expect(alerts.length).toBeGreaterThan(0);
    const result = payrollPolicy({ alerts, customer, history, otherOpenAlertCount: 0, screeningClear: true, inSuspectedCluster: false });
    expect(result.met).toBe(false);
  });

  it('is not met for structuring customers (not every alert is velocity_spike)', () => {
    const structurers = ds.labels.find((l) => l.scenario === 'structuring')!.customerIds;
    for (const id of structurers) {
      const customer = ds.customers.find((c) => c.id === id)!;
      const history = ds.transactions.filter((t) => t.customerId === id);
      const alerts = evaluateCustomer(customer, history, DEFAULT_RULE_CONFIGS).map((c) => ({ ruleId: c.ruleId, transactionIds: c.transactionIds }));
      const result = payrollPolicy({ alerts, customer, history, otherOpenAlertCount: 0, screeningClear: true, inSuspectedCluster: false });
      expect(result.met).toBe(false);
    }
  });
});

function fakeAnalysis(recommendation: AiAnalysis['recommendation']): AiAnalysis {
  return { narrative: 'n', riskFactors: [], mitigatingFactors: [], recommendation, confidenceNote: '' };
}

describe('decide', () => {
  it('a sanctions alert always routes to a human, even if AI says clear and policy is met', () => {
    const d = decide({
      hasMuleNetworkAlert: false,
      hasSanctionsAlert: true,
      validation: { ok: true, analysis: fakeAnalysis('clear') },
      payroll: { met: true },
    });
    expect(d.kind).toBe('human_review');
  });

  it('a mule_network alert always escalates with a SAR draft, even if AI says clear and policy is met', () => {
    const d = decide({
      hasMuleNetworkAlert: true,
      hasSanctionsAlert: false,
      validation: { ok: true, analysis: fakeAnalysis('clear') },
      payroll: { met: true },
    });
    expect(d.kind).toBe('escalated');
    if (d.kind === 'escalated') expect(d.wantsSar).toBe(true);
  });

  it('payroll met + AI escalate -> escalated (AI can block a clearance the policy would allow)', () => {
    const d = decide({
      hasMuleNetworkAlert: false,
      hasSanctionsAlert: false,
      validation: { ok: true, analysis: fakeAnalysis('escalate') },
      payroll: { met: true },
    });
    expect(d.kind).toBe('escalated');
  });

  it('payroll met + AI clear -> auto_cleared', () => {
    const d = decide({
      hasMuleNetworkAlert: false,
      hasSanctionsAlert: false,
      validation: { ok: true, analysis: fakeAnalysis('clear') },
      payroll: { met: true },
    });
    expect(d.kind).toBe('auto_cleared');
  });

  it('structuring / pass-through always escalate with SAR, even when the AI says needs_info or clear', () => {
    for (const recommendation of ['needs_info', 'clear'] as const) {
      const d = decide({
        hasMuleNetworkAlert: false,
        hasSanctionsAlert: false,
        hasTypologyAlert: true,
        validation: { ok: true, analysis: { narrative: 'n', riskFactors: [], mitigatingFactors: [], recommendation, confidenceNote: '' } },
        payroll: { met: true },
      });
      expect(d).toEqual({ kind: 'escalated', reason: 'typology_rule_always_escalate', wantsSar: true });
    }
  });

  it('invalid AI output -> escalated', () => {
    const d = decide({ hasMuleNetworkAlert: false, hasSanctionsAlert: false, validation: { ok: false, reason: 'bad shape' }, payroll: { met: true } });
    expect(d.kind).toBe('escalated');
    if (d.kind === 'escalated') expect(d.reason).toBe('ai_output_rejected');
  });

  it('AI clear but policy not met -> human_review', () => {
    const d = decide({
      hasMuleNetworkAlert: false,
      hasSanctionsAlert: false,
      validation: { ok: true, analysis: fakeAnalysis('clear') },
      payroll: { met: false },
    });
    expect(d.kind).toBe('human_review');
  });
});

describe('investigate worker failure handling', () => {
  it('reverts alerts to open, leaves the case pending, and dead-letters the job', async () => {
    const db = await freshDb();
    await insertCustomers(db, [customer('cus_x')]);
    await insertTransactions(db, [tx('tx1', 'cus_x')]);
    await db.query(
      `INSERT INTO rule_versions (id, rule_id, version, config, active, approved_by) VALUES ('velocity_spike@1','velocity_spike',1,'{}'::jsonb,true,'test')`,
    );
    await db.query(
      `INSERT INTO alerts (id, dedupe_key, customer_id, rule_version_id, severity, status, summary, evidence, sla_due_at)
       VALUES ('alt_1','dk-1','cus_x','velocity_spike@1','high','open','test alert','{}'::jsonb, now() + interval '1 day')`,
    );
    await db.query(`INSERT INTO alert_transactions (alert_id, transaction_id) VALUES ('alt_1','tx1')`);
    await db.query(`INSERT INTO jobs (queue, job_key, payload, status) VALUES ('screen','screen:cus_x:tx1','{}'::jsonb,'succeeded')`);

    const throwing: Investigator = {
      model: 'throws',
      promptVersion: 1,
      async investigate() {
        throw new Error('model down');
      },
      async draftSar() {
        return 'unused';
      },
    };

    const q = new InProcessQueue(db, { baseDelayMs: 1, maxAttempts: 2 });
    q.register('investigate', makeInvestigateWorker(throwing));
    await q.enqueue('investigate', { alertId: 'alt_1' }, { key: 'investigate:alt_1' });
    await q.drain();

    const alert = (await db.query<{ status: string }>('SELECT status FROM alerts WHERE id = $1', ['alt_1']))[0]!;
    expect(alert.status).toBe('open');

    const kase = (
      await db.query<{ disposition: string }>(
        `SELECT disposition FROM cases c JOIN case_alerts ca ON ca.case_id = c.id WHERE ca.alert_id = $1`,
        ['alt_1'],
      )
    )[0]!;
    expect(kase.disposition).toBe('pending');

    const job = (await db.query<{ status: string }>(`SELECT status FROM jobs WHERE queue = 'investigate' AND job_key = 'investigate:alt_1'`))[0]!;
    expect(job.status).toBe('dead_lettered');
    await db.close();
  });

  it('throws when screening has not yet succeeded for the customer (gate)', async () => {
    const db = await freshDb();
    await insertCustomers(db, [customer('cus_y')]);
    await insertTransactions(db, [tx('tx2', 'cus_y')]);
    await db.query(
      `INSERT INTO rule_versions (id, rule_id, version, config, active, approved_by) VALUES ('velocity_spike@1','velocity_spike',1,'{}'::jsonb,true,'test')`,
    );
    await db.query(
      `INSERT INTO alerts (id, dedupe_key, customer_id, rule_version_id, severity, status, summary, evidence, sla_due_at)
       VALUES ('alt_2','dk-2','cus_y','velocity_spike@1','high','open','test alert','{}'::jsonb, now() + interval '1 day')`,
    );
    await db.query(`INSERT INTO alert_transactions (alert_id, transaction_id) VALUES ('alt_2','tx2')`);
    // No 'screen' job row at all: the gate must block.

    const worker = makeInvestigateWorker(new FakeInvestigator());
    await expect(worker({ alertId: 'alt_2' }, { db, queue: new InProcessQueue(db, { baseDelayMs: 1 }) })).rejects.toThrow('screening pending');
    const alert = (await db.query<{ status: string }>('SELECT status FROM alerts WHERE id = $1', ['alt_2']))[0]!;
    expect(alert.status).toBe('open'); // gate throws before anything is touched
    await db.close();
  });

  async function seedOpenAlert(db: Db, customerId: string, alertId: string, ruleId: string, txId: string) {
    await insertCustomers(db, [customer(customerId)]);
    await insertTransactions(db, [tx(txId, customerId)]);
    await db.query(
      `INSERT INTO rule_versions (id, rule_id, version, config, active, approved_by) VALUES ($1,$2,1,'{}'::jsonb,true,'test') ON CONFLICT DO NOTHING`,
      [`${ruleId}@1`, ruleId],
    );
    await db.query(
      `INSERT INTO alerts (id, dedupe_key, customer_id, rule_version_id, severity, status, summary, evidence, sla_due_at)
       VALUES ($1,$2,$3,$4,'high','open','test alert','{}'::jsonb, now() + interval '1 day')`,
      [alertId, `dk-${alertId}`, customerId, `${ruleId}@1`],
    );
    await db.query('INSERT INTO alert_transactions (alert_id, transaction_id) VALUES ($1,$2)', [alertId, txId]);
    await db.query(`INSERT INTO jobs (queue, job_key, payload, status) VALUES ('screen', $1, '{}'::jsonb, 'succeeded')`, [`screen:${customerId}:${txId}`]);
  }

  function caseDispositionOf(db: Db, alertId: string): Promise<{ disposition: string } | undefined> {
    return db
      .query<{ disposition: string }>(`SELECT disposition FROM cases c JOIN case_alerts ca ON ca.case_id = c.id WHERE ca.alert_id = $1`, [alertId])
      .then((r) => r[0]);
  }

  it('a sanctions alert reaches human_review (case disposition; alerts stay investigating)', async () => {
    const db = await freshDb();
    await seedOpenAlert(db, 'cus_s', 'alt_s', 'potential_sanctions_match', 'tx6');

    await makeInvestigateWorker(new FakeInvestigator())({ alertId: 'alt_s' }, { db, queue: new InProcessQueue(db, { baseDelayMs: 1 }) });

    const alert = (await db.query<{ status: string }>('SELECT status FROM alerts WHERE id = $1', ['alt_s']))[0]!;
    expect(alert.status).toBe('investigating');
    expect((await caseDispositionOf(db, 'alt_s'))?.disposition).toBe('human_review');
    await db.close();
  });

  it('an AI needs_info recommendation reaches human_review', async () => {
    const db = await freshDb();
    await seedOpenAlert(db, 'cus_n', 'alt_n', 'velocity_spike', 'tx7');

    const needsInfo: Investigator = {
      model: 'needs-info-stub',
      promptVersion: 1,
      async investigate() {
        return { narrative: 'n', riskFactors: [], mitigatingFactors: [], recommendation: 'needs_info', confidenceNote: '' };
      },
      async draftSar() {
        return 'unused';
      },
    };
    await makeInvestigateWorker(needsInfo)({ alertId: 'alt_n' }, { db, queue: new InProcessQueue(db, { baseDelayMs: 1 }) });

    expect((await caseDispositionOf(db, 'alt_n'))?.disposition).toBe('human_review');
    await db.close();
  });

  it('a mid-flight failure after saving the analysis reverts alerts to open and leaves the case pending', async () => {
    const db = await freshDb();
    await seedOpenAlert(db, 'cus_z', 'alt_z', 'velocity_spike', 'tx8');

    // Simulates a DB failure partway through (e.g. saving the ai_analyses row), well after the
    // alerts were flipped to 'investigating' - exercises the broad try/catch, not just the AI call.
    const failingDb: Db = {
      query: ((sql: string, params?: unknown[]) => {
        if (sql.includes('INSERT INTO ai_analyses')) throw new Error('simulated db failure');
        return db.query(sql, params);
      }) as Db['query'],
      exec: (sql: string) => db.exec(sql),
      transaction: (fn) => db.transaction(fn),
      close: () => db.close(),
    };

    await expect(
      makeInvestigateWorker(new FakeInvestigator())({ alertId: 'alt_z' }, { db: failingDb, queue: new InProcessQueue(db, { baseDelayMs: 1 }) }),
    ).rejects.toThrow('simulated db failure');

    const alert = (await db.query<{ status: string }>('SELECT status FROM alerts WHERE id = $1', ['alt_z']))[0]!;
    expect(alert.status).toBe('open');
    expect((await caseDispositionOf(db, 'alt_z'))?.disposition).toBe('pending');
    await db.close();
  });
});

describe('assignCase concurrency', () => {
  it('two sibling alerts converge on one case; each alert claimed exactly once', async () => {
    const db = await freshDb();
    await insertCustomers(db, [customer('cus_w')]);
    await insertTransactions(db, [tx('tx4', 'cus_w'), tx('tx5', 'cus_w')]);
    await db.query(
      `INSERT INTO rule_versions (id, rule_id, version, config, active, approved_by) VALUES ('velocity_spike@1','velocity_spike',1,'{}'::jsonb,true,'test')`,
    );
    await db.query(
      `INSERT INTO alerts (id, dedupe_key, customer_id, rule_version_id, severity, status, summary, evidence, sla_due_at)
       VALUES ('alt_a','dk-a','cus_w','velocity_spike@1','high','open','test','{}'::jsonb, now() + interval '1 day'),
              ('alt_b','dk-b','cus_w','velocity_spike@1','high','open','test','{}'::jsonb, now() + interval '1 day')`,
    );
    await db.query(`INSERT INTO alert_transactions (alert_id, transaction_id) VALUES ('alt_a','tx4'), ('alt_b','tx5')`);

    const [resA, resB] = await Promise.all([assignCase(db, 'alt_a'), assignCase(db, 'alt_b')]);
    expect(resA.caseId).toBe(resB.caseId);

    const rows = await db.query<{ alert_id: string; case_id: string }>(`SELECT alert_id, case_id FROM case_alerts WHERE alert_id IN ('alt_a','alt_b')`);
    expect(rows).toHaveLength(2); // each alert claimed exactly once
    expect(new Set(rows.map((r) => r.case_id)).size).toBe(1); // both in the same case
    await db.close();
  });
});

describe('full replay dispositions', () => {
  it('matches the planted scenario outcomes with zero wrongful auto-clears', async () => {
    const db = await freshDb();
    await seedDatabase(db);
    const q = new InProcessQueue(db, { baseDelayMs: 1 });
    registerWorkers(q, { investigator: new FakeInvestigator() });
    await replayTransactions(db, q, ds.transactions, { mode: 'instant' });
    await q.drain();

    async function dispositionsFor(customerId: string): Promise<string[]> {
      const rows = await db.query<{ disposition: string }>(
        `SELECT DISTINCT c.disposition FROM cases c
         JOIN case_alerts ca ON ca.case_id = c.id
         JOIN alerts a ON a.id = ca.alert_id
         WHERE a.customer_id = $1`,
        [customerId],
      );
      return rows.map((r) => r.disposition);
    }

    // Strict payroll@1: the first payday spike has only 1 prior payment and stays unresolved, which
    // then blocks the later one ("no other open alerts"). Owner decision: keep the policy strict.
    for (const id of ['cus_043', 'cus_044', 'cus_045']) {
      expect(await dispositionsFor(id)).toEqual(['human_review']);
    }
    for (const id of ['cus_046', 'cus_047', 'cus_048', 'cus_049']) {
      expect(await dispositionsFor(id)).toEqual(['escalated']);
    }
    expect(await dispositionsFor('cus_050')).toEqual(['human_review']); // sanctions: always human
    expect(await dispositionsFor('cus_034')).toEqual(['human_review']); // velocity FP, no employer: human, not auto-cleared

    const sarRows = await db.query<{ sar_draft: string | null }>(
      `SELECT c.sar_draft FROM cases c
       JOIN case_alerts ca ON ca.case_id = c.id JOIN alerts a ON a.id = ca.alert_id
       WHERE a.customer_id IN ('cus_046','cus_047') AND c.disposition = 'escalated'`,
    );
    expect(sarRows.length).toBeGreaterThan(0);
    for (const row of sarRows) expect(row.sar_draft).toBeTruthy();

    const payrollIds = ['cus_043', 'cus_044', 'cus_045'];
    const wrongfulAutoClears = await db.query<{ id: string }>(
      `SELECT DISTINCT c.id FROM cases c
       JOIN case_alerts ca ON ca.case_id = c.id JOIN alerts a ON a.id = ca.alert_id
       WHERE c.disposition = 'auto_cleared' AND a.customer_id NOT IN (${payrollIds.map((id) => `'${id}'`).join(',')})`,
    );
    expect(wrongfulAutoClears).toHaveLength(0);

    await db.close();
  }, 120_000);
});

describe('officer recheck (payroll@1 demo path)', () => {
  it('after the officer clears the older payday alert, a recheck auto-clears the newer one', async () => {
    const db = await freshDb();
    await seedDatabase(db);
    const q = new InProcessQueue(db, { baseDelayMs: 1 });
    registerWorkers(q, { investigator: new FakeInvestigator() });
    await replayTransactions(db, q, ds.transactions.filter((t) => t.customerId === 'cus_043'), { mode: 'instant' });
    await q.drain();

    // Oldest first, by the latest transaction each alert covers.
    const alerts = await db.query<{ id: string; case_id: string }>(
      `SELECT a.id, ca.case_id FROM alerts a JOIN case_alerts ca ON ca.alert_id = a.id
       JOIN alert_transactions at ON at.alert_id = a.id JOIN transactions t ON t.id = at.transaction_id
       WHERE a.customer_id = 'cus_043' GROUP BY a.id, ca.case_id ORDER BY max(t.occurred_at)`,
    );
    expect(alerts).toHaveLength(2);
    const [older, newer] = alerts as [{ id: string; case_id: string }, { id: string; case_id: string }];
    const disposition = async (caseId: string) =>
      (await db.query<{ disposition: string }>('SELECT disposition FROM cases WHERE id = $1', [caseId]))[0]!.disposition;
    expect(await disposition(newer.case_id)).toBe('human_review');

    // Recheck while the older alert is still open: still blocked.
    await q.enqueue('investigate', { alertId: newer.id, recheck: true }, { key: 'recheck-1' });
    await q.drain();
    expect(await disposition(newer.case_id)).toBe('human_review');

    // A plain (non-recheck) investigate never reopens a decided case.
    await db.query(`UPDATE alerts SET status = 'cleared' WHERE id = $1`, [older.id]); // officer clear
    await q.enqueue('investigate', { alertId: newer.id }, { key: 'plain' });
    await q.drain();
    expect(await disposition(newer.case_id)).toBe('human_review');

    await q.enqueue('investigate', { alertId: newer.id, recheck: true }, { key: 'recheck-2' });
    await q.drain();
    expect(await disposition(newer.case_id)).toBe('auto_cleared');
    const status = await db.query<{ status: string }>('SELECT status FROM alerts WHERE id = $1', [newer.id]);
    expect(status[0]!.status).toBe('cleared');

    // Once decided by the agent, a further recheck is a no-op (only human_review cases re-run).
    await q.enqueue('investigate', { alertId: newer.id, recheck: true }, { key: 'recheck-3' });
    await q.drain();
    expect(await disposition(newer.case_id)).toBe('auto_cleared');
    await db.close();
  }, 120_000);
});
