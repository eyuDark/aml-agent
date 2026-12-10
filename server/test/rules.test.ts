import { describe, expect, it } from 'vitest';
import { toMinor, type Customer, type Transaction } from '../src/domain/types.js';
import { DEFAULT_RULE_CONFIGS } from '../src/rules/config.js';
import { rapidPassThrough, structuring, velocitySpike } from '../src/rules/rules.js';
import { evaluateAll, evaluateCustomer } from '../src/rules/engine.js';
import { evaluate } from '../src/rules/evaluation.js';
import { generateDataset } from '../src/synthetic/generate.js';

const customer: Customer = {
  id: 'c1', name: 'Test Customer', segment: 'freelancer', walletAddress: '0x1',
  onboardingRisk: 'low', expectedMonthlyVolumeMinor: 0, createdAt: '2026-01-01T00:00:00Z',
};
let seq = 0;
function t(direction: 'in' | 'out', usdc: number, at: string, counterparty = 'Someone'): Transaction {
  seq += 1;
  return {
    id: `t${String(seq).padStart(3, '0')}`, provider: 'test', paymentKey: `k${seq}`, customerId: 'c1', direction,
    counterpartyName: counterparty, counterpartyAddress: `0x${seq}`, amountMinor: toMinor(usdc, 'USDC'), feeMinor: 0,
    currency: 'USDC', status: 'complete', occurredAt: at,
  };
}
const S = DEFAULT_RULE_CONFIGS.structuring;
const V = DEFAULT_RULE_CONFIGS.velocity_spike;
const P = DEFAULT_RULE_CONFIGS.rapid_pass_through;

describe('structuring', () => {
  it('fires on 3+ deposits just under the threshold inside 48h', () => {
    const txs = [t('in', 950, '2026-03-01T09:00:00Z'), t('in', 980, '2026-03-01T20:00:00Z'), t('in', 920, '2026-03-02T15:00:00Z')];
    const [a, ...rest] = structuring(customer, txs, S.config, S.version);
    expect(rest).toHaveLength(0);
    expect(a!.transactionIds).toHaveLength(3);
    expect(a!.evidence.depositCount).toBe(3);
  });
  it('ignores deposits at or above the threshold, below the band, or spread out', () => {
    const txs = [
      t('in', 1000, '2026-03-01T09:00:00Z'), // at threshold
      t('in', 850, '2026-03-01T10:00:00Z'), // below 10% band
      t('in', 950, '2026-03-01T11:00:00Z'),
      t('in', 960, '2026-03-04T11:00:00Z'), // outside 48h
    ];
    expect(structuring(customer, txs, S.config, S.version)).toHaveLength(0);
  });
  it('is deterministic: same history, same dedupe key', () => {
    const txs = [t('in', 950, '2026-03-01T09:00:00Z'), t('in', 980, '2026-03-01T20:00:00Z'), t('in', 920, '2026-03-02T15:00:00Z')];
    expect(structuring(customer, txs, S.config, S.version)[0]!.dedupeKey).toBe(structuring(customer, [...txs].reverse(), S.config, S.version)[0]!.dedupeKey);
  });
});

describe('velocity spike', () => {
  const baseline = Array.from({ length: 40 }, (_, d) => t('out', 20, new Date(Date.UTC(2026, 1, 1 + d, 12)).toISOString()));
  it('fires when 24h volume exceeds 5x the daily average and the floor', () => {
    const alerts = velocitySpike(customer, [...baseline, t('in', 3000, '2026-03-13T09:00:00Z')], V.config, V.version);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.evidence.ratio).toBeGreaterThan(5);
  });
  it('does not fire below the absolute floor', () => {
    expect(velocitySpike(customer, [...baseline, t('in', 500, '2026-03-13T09:00:00Z')], V.config, V.version)).toHaveLength(0);
  });
  it('skips customers without enough history for a baseline', () => {
    const young = [t('out', 10, '2026-03-01T09:00:00Z'), t('in', 5000, '2026-03-05T09:00:00Z')];
    expect(velocitySpike(customer, young, V.config, V.version)).toHaveLength(0);
  });
  it('raises one alert per spike, not one per transaction', () => {
    const spike = [t('in', 3000, '2026-03-13T09:00:00Z'), t('out', 900, '2026-03-13T12:00:00Z'), t('out', 400, '2026-03-13T18:00:00Z')];
    expect(velocitySpike(customer, [...baseline, ...spike], V.config, V.version)).toHaveLength(1);
  });
});

describe('rapid pass-through', () => {
  it('fires when 80%+ of a large inbound leaves within 24h', () => {
    const txs = [t('in', 3000, '2026-03-01T10:00:00Z'), t('out', 2700, '2026-03-01T15:00:00Z', 'Offshore Ltd')];
    const [a] = rapidPassThrough(customer, txs, P.config, P.version);
    expect(a!.evidence.outflowPct).toBe(90);
    expect(a!.evidence.mainBeneficiary).toBe('Offshore Ltd');
  });
  it('does not fire for salary followed by rent', () => {
    const txs = [t('in', 3000, '2026-03-25T09:00:00Z'), t('out', 900, '2026-03-25T15:00:00Z')];
    expect(rapidPassThrough(customer, txs, P.config, P.version)).toHaveLength(0);
  });
  it('does not fire when the outflow is after the window', () => {
    const txs = [t('in', 3000, '2026-03-01T10:00:00Z'), t('out', 2900, '2026-03-02T11:00:00Z')];
    expect(rapidPassThrough(customer, txs, P.config, P.version)).toHaveLength(0);
  });
  it('ignores pending and failed transactions', () => {
    const out = { ...t('out', 2900, '2026-03-01T12:00:00Z'), status: 'failed' as const };
    expect(rapidPassThrough(customer, [t('in', 3000, '2026-03-01T10:00:00Z'), out], P.config, P.version)).toHaveLength(0);
  });
});

describe('labelled synthetic dataset', () => {
  const ds = generateDataset();
  const alerts = evaluateAll(ds.customers, ds.transactions);
  const report = evaluate(ds, alerts);

  it('is deterministic for a given seed', () => {
    const again = generateDataset();
    expect(again.transactions.length).toBe(ds.transactions.length);
    expect(again.transactions[100]).toEqual(ds.transactions[100]);
  });
  it('catches every planted case the rules engine is responsible for', () => {
    expect(report.scenarios.flatMap((s) => s.missed)).toEqual([]);
    expect(report.recall.value).toBe(1);
  });
  it('keeps the mule ring invisible to single-account rules (network detection must find it)', () => {
    const ring = ds.labels.find((l) => l.scenario === 'mule_ring')!;
    expect(alerts.filter((a) => ring.customerIds.includes(a.customerId))).toEqual([]);
  });
  it('does not alert on the benign family cluster', () => {
    const fam = ds.labels.find((l) => l.scenario === 'family_cluster')!;
    expect(alerts.filter((a) => fam.customerIds.includes(a.customerId))).toEqual([]);
  });
  it('keeps the false-positive rate on benign customers under 10%', () => {
    expect(report.falsePositives.rate).toBeLessThan(0.1);
  });
  it('point-in-time evaluation never sees the future', () => {
    const c = ds.customers.find((x) => x.id === ds.labels.find((l) => l.scenario === 'structuring')!.customerIds[0])!;
    const before = evaluateCustomer(c, ds.transactions, DEFAULT_RULE_CONFIGS, { asOf: ds.periodStart });
    expect(before).toEqual([]);
  });
});
