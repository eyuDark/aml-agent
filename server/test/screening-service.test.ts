import { describe, expect, it } from 'vitest';
import { migrate, openPglite, type Db } from '../src/db/index.js';
import { insertCustomers, insertTransactions } from '../src/db/repo.js';
import { seedDatabase } from '../src/db/seed.js';
import type { Customer, Transaction } from '../src/domain/types.js';
import { InProcessQueue } from '../src/pipeline/in-process.js';
import { makeScreenWorker } from '../src/pipeline/workers/screen.js';
import { registerWorkers } from '../src/pipeline/workers/index.js';
import { replayTransactions } from '../src/ingest/replay.js';
import { generateDataset } from '../src/synthetic/generate.js';
import { screenCounterparty } from '../src/screening/service.js';
import type { ScreeningEntityType, ScreeningProvider } from '../src/screening/provider.js';

async function freshDb(): Promise<Db> {
  const db = await openPglite();
  await migrate(db);
  return db;
}

function fakeProvider(scoreByName: Record<string, number>): ScreeningProvider & { calls: string[] } {
  const calls: string[] = [];
  return {
    name: 'fake-watchlist',
    calls,
    async screen(name: string, _entityType: ScreeningEntityType) {
      calls.push(name);
      const score = scoreByName[name] ?? 0;
      return { provider: 'fake-watchlist', bestScore: score, candidates: score > 0 ? [{ listedName: name, listId: 'L1', score }] : [] };
    },
  };
}

function throwingProvider(): ScreeningProvider {
  return {
    name: 'fake-throw',
    async screen() {
      throw new Error('provider down');
    },
  };
}

function customer(id: string, name: string): Customer {
  return {
    id,
    name,
    segment: 'salaried',
    walletAddress: `0x${id.padEnd(40, '0')}`,
    onboardingRisk: 'low',
    expectedMonthlyVolumeMinor: 1_000_000,
    createdAt: '2026-01-01T00:00:00.000Z',
  };
}

function outboundTx(id: string, customerId: string, counterpartyName: string): Transaction {
  return {
    id,
    provider: 'replay',
    paymentKey: `pay-${id}`,
    customerId,
    direction: 'out',
    counterpartyName,
    counterpartyAddress: '0xabc',
    amountMinor: 100_000,
    feeMinor: 100,
    currency: 'USDC',
    status: 'complete',
    occurredAt: '2026-01-02T00:00:00.000Z',
  };
}

async function activateSanctionsRuleVersion(db: Db): Promise<void> {
  await db.query(
    `INSERT INTO rule_versions (id, rule_id, version, config, active, approved_by)
     VALUES ('potential_sanctions_match@1','potential_sanctions_match',1,'{"threshold":0.85,"provider":"fake-watchlist"}'::jsonb,true,'test')`,
  );
}

describe('screenCounterparty', () => {
  it('reuses a cached result and never calls the provider twice', async () => {
    const db = await freshDb();
    const provider = fakeProvider({ 'John Doe': 0.2 });
    const first = await screenCounterparty(db, provider, 'John Doe');
    const second = await screenCounterparty(db, provider, 'John Doe');
    expect(provider.calls).toEqual(['John Doe']);
    expect(second.subjectId).toBe(first.subjectId);
    expect(second.reviewStatus).toBe('clear');
    await db.close();
  });
});

describe('screen worker', () => {
  it('raises a high-severity potential_sanctions_match alert for a >=0.85 score', async () => {
    const db = await freshDb();
    await insertCustomers(db, [customer('cus_a', 'Customer A')]);
    await insertTransactions(db, [outboundTx('t1', 'cus_a', 'Bad Actor')]);
    await activateSanctionsRuleVersion(db);

    const q = new InProcessQueue(db, { baseDelayMs: 1 });
    q.register('screen', makeScreenWorker(fakeProvider({ 'Bad Actor': 0.9 })));
    await q.enqueue('screen', { customerId: 'cus_a' }, { key: 'screen:cus_a:t1' });
    await q.drain();

    const alerts = await db.query<{ rule_version_id: string; severity: string; customer_id: string }>('SELECT * FROM alerts');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.rule_version_id).toBe('potential_sanctions_match@1');
    expect(alerts[0]!.severity).toBe('high');
    expect(alerts[0]!.customer_id).toBe('cus_a');

    const results = await db.query<{ review_status: string }>('SELECT review_status FROM screening_results');
    expect(results).toHaveLength(1);
    expect(results[0]!.review_status).toBe('pending_review');
    await db.close();
  });

  it('a benign name scores clear and raises no alert', async () => {
    const db = await freshDb();
    await insertCustomers(db, [customer('cus_b', 'Customer B')]);
    await insertTransactions(db, [outboundTx('t2', 'cus_b', 'Harmless Person')]);
    await activateSanctionsRuleVersion(db);

    const q = new InProcessQueue(db, { baseDelayMs: 1 });
    q.register('screen', makeScreenWorker(fakeProvider({ 'Harmless Person': 0.1 })));
    await q.enqueue('screen', { customerId: 'cus_b' }, { key: 'screen:cus_b:t2' });
    await q.drain();

    const alerts = await db.query('SELECT * FROM alerts');
    expect(alerts).toHaveLength(0);
    const results = await db.query<{ review_status: string }>('SELECT review_status FROM screening_results');
    expect(results).toHaveLength(1);
    expect(results[0]!.review_status).toBe('clear');
    await db.close();
  });

  it('dead-letters on provider failure, audits screening_failed, and clears nothing', async () => {
    const db = await freshDb();
    await insertCustomers(db, [customer('cus_c', 'Customer C')]);
    await insertTransactions(db, [outboundTx('t3', 'cus_c', 'Someone')]);
    await activateSanctionsRuleVersion(db);

    const q = new InProcessQueue(db, { baseDelayMs: 1, maxAttempts: 2 });
    q.register('screen', makeScreenWorker(throwingProvider()));
    await q.enqueue('screen', { customerId: 'cus_c' }, { key: 'screen:cus_c:t3' });
    await q.drain();

    const jobs = await db.query<{ status: string }>(`SELECT status FROM jobs WHERE queue = 'screen' AND job_key = 'screen:cus_c:t3'`);
    expect(jobs[0]!.status).toBe('dead_lettered');

    const audits = await db.query<{ action: string }>(`SELECT action FROM audit_events WHERE entity = 'customer' AND entity_id = 'cus_c'`);
    expect(audits.some((a) => a.action === 'screening_failed')).toBe(true);

    const results = await db.query('SELECT * FROM screening_results');
    expect(results).toHaveLength(0);
    const alerts = await db.query('SELECT * FROM alerts');
    expect(alerts).toHaveLength(0);
    await db.close();
  });

  it('does not screen a counterparty that is one of our own customers', async () => {
    const db = await freshDb();
    await insertCustomers(db, [customer('cus_d', 'Customer D'), customer('cus_e', 'Customer E')]);
    await insertTransactions(db, [outboundTx('t4', 'cus_d', 'Customer E')]);
    await activateSanctionsRuleVersion(db);

    const provider = fakeProvider({ 'Customer E': 0.99 });
    const q = new InProcessQueue(db, { baseDelayMs: 1 });
    q.register('screen', makeScreenWorker(provider));
    await q.enqueue('screen', { customerId: 'cus_d' }, { key: 'screen:cus_d:t4' });
    await q.drain();

    expect(provider.calls).toEqual([]);
    const subjects = await db.query('SELECT * FROM screening_subjects');
    expect(subjects).toHaveLength(0);
    const alerts = await db.query('SELECT * FROM alerts');
    expect(alerts).toHaveLength(0);
    await db.close();
  });
});

describe('full replay', () => {
  it('potential_sanctions_match alerts fire for exactly cus_050', async () => {
    const db = await freshDb();
    await seedDatabase(db);
    const ds = generateDataset();

    const q = new InProcessQueue(db, { baseDelayMs: 1 });
    registerWorkers(q);
    await replayTransactions(db, q, ds.transactions, { mode: 'instant' });
    await q.drain();

    const rows = await db.query<{ customer_id: string }>(
      `SELECT DISTINCT customer_id FROM alerts WHERE rule_version_id LIKE 'potential_sanctions_match@%' ORDER BY customer_id`,
    );
    expect(rows.map((r) => r.customer_id)).toEqual(['cus_050']);
    await db.close();
  }, 60_000);
});
