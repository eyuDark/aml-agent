import { describe, expect, it } from 'vitest';
import { migrate, openPglite, type Db } from '../src/db/index.js';
import { seedDatabase } from '../src/db/seed.js';
import { InProcessQueue } from '../src/pipeline/in-process.js';
import { registerWorkers } from '../src/pipeline/workers/index.js';
import { FakeInvestigator } from '../src/ai/fake.js';
import { replayTransactions } from '../src/ingest/replay.js';
import { generateDataset, type ScenarioLabel } from '../src/synthetic/generate.js';
import { diffAlertKeys, runBacktest } from '../src/backtest/backtest.js';
import { rulePerformance } from '../src/backtest/performance.js';
import { DEFAULT_RULE_CONFIGS } from '../src/rules/config.js';
import { createApp } from '../src/api/app.js';
import type { JobQueue } from '../src/pipeline/queue.js';
import type { RuleView } from '../src/api/contract.js';

async function freshDb(): Promise<Db> {
  const db = await openPglite();
  await migrate(db);
  return db;
}

function fakeQueue(): JobQueue {
  return { async enqueue() {} };
}

async function listen(db: Db) {
  const app = createApp({
    db,
    queue: fakeQueue(),
    circle: { getPublicKey: async () => { throw new Error('not used'); }, usdcTokenIds: new Set(), environment: 'test' },
  });
  const server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const { port } = server.address() as { port: number };
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

const ds = generateDataset();

const sampleLabels: ScenarioLabel[] = [
  { scenario: 's1', description: '', customerIds: ['cus_1'], expectedRules: ['velocity_spike'], expectedOutcome: 'escalate' },
  { scenario: 's2', description: '', customerIds: ['cus_2'], expectedRules: [], expectedOutcome: 'none' },
];

describe('diffAlertKeys', () => {
  it('is empty when live and proposed match', () => {
    const live = [{ key: 'velocity_spike:cus_1:tx_1', customerId: 'cus_1' }];
    const diff = diffAlertKeys(live, live, sampleLabels, 'velocity_spike');
    expect(diff.added).toEqual([]);
    expect(diff.removed).toEqual([]);
    expect(diff.falsePositivesAvoided).toBe(0);
    expect(diff.newlyMissed).toEqual([]);
  });

  it('marks a removed alert on an unlabelled customer as benign (false positive avoided)', () => {
    const live = [{ key: 'velocity_spike:cus_2:tx_1', customerId: 'cus_2' }];
    const diff = diffAlertKeys(live, [], sampleLabels, 'velocity_spike');
    expect(diff.removed).toEqual([{ key: 'velocity_spike:cus_2:tx_1', customerId: 'cus_2', benign: true }]);
    expect(diff.falsePositivesAvoided).toBe(1);
    expect(diff.newlyMissed).toEqual([]);
  });

  it('flags a newly missed detection for a suspicious customer with zero proposed alerts', () => {
    const live = [{ key: 'velocity_spike:cus_1:tx_1', customerId: 'cus_1' }];
    const diff = diffAlertKeys(live, [], sampleLabels, 'velocity_spike');
    expect(diff.removed[0]!.benign).toBe(false);
    expect(diff.falsePositivesAvoided).toBe(0);
    expect(diff.newlyMissed).toEqual([{ scenario: 's1', customerId: 'cus_1' }]);
  });

  it('reports alerts present only in the proposed set as added', () => {
    const proposed = [{ key: 'velocity_spike:cus_3:tx_9', customerId: 'cus_3' }];
    const diff = diffAlertKeys([], proposed, sampleLabels, 'velocity_spike');
    expect(diff.added).toEqual([{ key: 'velocity_spike:cus_3:tx_9', customerId: 'cus_3' }]);
  });

  it('does not flag newlyMissed when the label does not expect this rule', () => {
    const live = [{ key: 'structuring:cus_1:tx_1', customerId: 'cus_1' }];
    const diff = diffAlertKeys(live, [], sampleLabels, 'structuring'); // cus_1's label expects velocity_spike, not structuring
    expect(diff.newlyMissed).toEqual([]);
  });
});

describe('runBacktest + rules API (full instant replay)', () => {
  it('backtests, approves a new version, and reports performance', async () => {
    const db = await freshDb();
    await seedDatabase(db);
    const q = new InProcessQueue(db, { baseDelayMs: 1 });
    registerWorkers(q, { investigator: new FakeInvestigator() });
    await replayTransactions(db, q, ds.transactions, { mode: 'instant' });
    await q.drain();

    // Current config vs. itself: zero diff (the milestone's correctness test).
    const zero = await runBacktest(db, 'velocity_spike', DEFAULT_RULE_CONFIGS.velocity_spike.config);
    expect(zero.added).toEqual([]);
    expect(zero.removed).toEqual([]);

    // Looser multiplier: should drop the merchant false positive (cus_034, benign) without
    // losing any planted velocity_spike detection (payroll scenario).
    const loose = await runBacktest(db, 'velocity_spike', { ...DEFAULT_RULE_CONFIGS.velocity_spike.config, multiplier: 8 });
    const removedCus034 = loose.removed.filter((r) => r.customerId === 'cus_034');
    expect(removedCus034.length).toBeGreaterThan(0);
    expect(removedCus034.every((r) => r.benign)).toBe(true);
    expect(loose.falsePositivesAvoided).toBeGreaterThanOrEqual(1);
    expect(loose.newlyMissed).toEqual([]);

    const { server, baseUrl } = await listen(db);
    try {
      const bad = await fetch(`${baseUrl}/api/rules/velocity_spike/backtests`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ config: { ...DEFAULT_RULE_CONFIGS.velocity_spike.config, multiplier: -1 } }),
      });
      expect(bad.status).toBe(400);

      const rulesBefore = (await (await fetch(`${baseUrl}/api/rules`)).json()) as RuleView[];
      expect(rulesBefore.find((r) => r.ruleId === 'velocity_spike')!.active.id).toBe('velocity_spike@1');

      const approve = await fetch(`${baseUrl}/api/rules/velocity_spike/versions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ backtestId: loose.id, note: 'widen velocity threshold' }),
      });
      expect(approve.status).toBe(200);
      const view = (await approve.json()) as RuleView;
      expect(view.active.id).toBe('velocity_spike@2');
      expect(view.history.find((h) => h.id === 'velocity_spike@1')!.active).toBe(false);

      const auditRows = await db.query<{ id: number }>(
        `SELECT id FROM audit_events WHERE entity = 'rule' AND action = 'rule_version_approved' AND entity_id = 'velocity_spike@2'`,
      );
      expect(auditRows).toHaveLength(1);

      // Same backtest again: its base version (velocity_spike@1) is no longer active -> stale.
      const stale = await fetch(`${baseUrl}/api/rules/velocity_spike/versions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ backtestId: loose.id, note: 'widen velocity threshold again' }),
      });
      expect(stale.status).toBe(409);

      const perf = await rulePerformance(db);
      expect(new Set(perf.map((p) => p.ruleId))).toEqual(new Set(['structuring', 'velocity_spike', 'rapid_pass_through']));
      for (const p of perf) {
        expect(p.alerts).toBeGreaterThan(0);
        for (const n of [p.open, p.escalated, p.autoCleared, p.officerCleared]) {
          expect(n).toBeGreaterThanOrEqual(0);
          expect(n).toBeLessThanOrEqual(p.alerts);
        }
        expect(p.labelledPrecision === null || (p.labelledPrecision >= 0 && p.labelledPrecision <= 1)).toBe(true);
      }
    } finally {
      server.close();
    }

    await db.close();
  }, 120_000);
});
