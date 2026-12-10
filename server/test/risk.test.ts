import { describe, expect, it } from 'vitest';
import { migrate, openPglite, type Db } from '../src/db/index.js';
import { insertCustomers } from '../src/db/repo.js';
import type { Customer, RiskRating } from '../src/domain/types.js';
import { clamp, computeComponents, totalScore, type RiskState } from '../src/risk/score.js';
import { recomputeRisk, setRiskOverride } from '../src/risk/service.js';

async function freshDb(): Promise<Db> {
  const db = await openPglite();
  await migrate(db);
  return db;
}

function customer(id: string, onboardingRisk: RiskRating = 'low'): Customer {
  return {
    id,
    name: 'Test Customer',
    segment: 'salaried',
    walletAddress: `0x${id.padEnd(40, '0')}`,
    onboardingRisk,
    expectedMonthlyVolumeMinor: 1_000_000,
    createdAt: '2026-01-01T00:00:00.000Z',
  };
}

function baseState(): RiskState {
  return {
    onboardingRisk: 'low',
    unresolvedAlerts: [],
    screeningPendingSubjectId: null,
    clusterMember: null,
    sharesIdentifierWithEscalated: null,
    sarApprovedCaseIds: [],
    officerClearedAlertIds: [],
    officerOverrideDelta: undefined,
  };
}

describe('computeComponents (pure)', () => {
  it('weighs onboarding risk low/medium/high', () => {
    expect(totalScore(computeComponents({ ...baseState(), onboardingRisk: 'low' }))).toBe(10);
    expect(totalScore(computeComponents({ ...baseState(), onboardingRisk: 'medium' }))).toBe(25);
    expect(totalScore(computeComponents({ ...baseState(), onboardingRisk: 'high' }))).toBe(40);
  });

  it('adds one component per unresolved alert, weighted by severity', () => {
    const c = computeComponents({
      ...baseState(),
      unresolvedAlerts: [
        { id: 'a1', severity: 'high' },
        { id: 'a2', severity: 'medium' },
        { id: 'a3', severity: 'low' },
      ],
    });
    expect(c['alert:a1']).toBe(25);
    expect(c['alert:a2']).toBe(15);
    expect(c['alert:a3']).toBe(5);
  });

  it('adds screening/cluster/shared-identifier/sar/officer-clear components', () => {
    const c = computeComponents({
      ...baseState(),
      screeningPendingSubjectId: 'scr_1',
      clusterMember: { clusterId: 'clu_1' },
      sharesIdentifierWithEscalated: { customerId: 'cus_x' },
      sarApprovedCaseIds: ['case_1', 'case_2'],
      officerClearedAlertIds: ['alt_1'],
    });
    expect(c['screening:scr_1']).toBe(30);
    expect(c['cluster:clu_1']).toBe(25);
    expect(c['shared_identifier:cus_x']).toBe(10);
    expect(c['sar_approved:case_1']).toBe(20);
    expect(c['sar_approved:case_2']).toBe(20);
    expect(c['officer_clear:alt_1']).toBe(-5);
  });

  it('clamps the total to 0..100', () => {
    const manyHighAlerts = Array.from({ length: 10 }, (_, i) => ({ id: `a${i}`, severity: 'high' as const }));
    expect(totalScore(computeComponents({ ...baseState(), onboardingRisk: 'high', unresolvedAlerts: manyHighAlerts }))).toBe(100);
    expect(clamp(-50)).toBe(0);
    expect(clamp(150)).toBe(100);
  });

  it('carries an existing officer_override component through unchanged', () => {
    const c = computeComponents({ ...baseState(), officerOverrideDelta: 42 });
    expect(c['officer_override']).toBe(42);
    expect(computeComponents({ ...baseState() })['officer_override']).toBeUndefined();
  });
});

describe('recomputeRisk', () => {
  it('writes one event per changed component and nothing when nothing changed', async () => {
    const db = await freshDb();
    await insertCustomers(db, [customer('cus_r1', 'medium')]);

    await recomputeRisk(db, 'cus_r1');
    expect((await db.query<{ score: number }>('SELECT score FROM risk_scores WHERE customer_id = $1', ['cus_r1']))[0]!.score).toBe(25);
    expect(await db.query('SELECT 1 FROM risk_score_events WHERE customer_id = $1', ['cus_r1'])).toHaveLength(1); // just 'onboarding'

    await recomputeRisk(db, 'cus_r1'); // idempotent: no change -> no writes
    expect(await db.query('SELECT 1 FROM risk_score_events WHERE customer_id = $1', ['cus_r1'])).toHaveLength(1);

    await db.query(
      `INSERT INTO rule_versions (id, rule_id, version, config, active, approved_by)
       VALUES ('velocity_spike@1','velocity_spike',1,'{}'::jsonb,true,'test') ON CONFLICT DO NOTHING`,
    );
    await db.query(
      `INSERT INTO alerts (id, dedupe_key, customer_id, rule_version_id, severity, status, summary, evidence, sla_due_at)
       VALUES ('alt_r1','dk-r1','cus_r1','velocity_spike@1','high','open','t','{}'::jsonb, now() + interval '1 day')`,
    );
    await recomputeRisk(db, 'cus_r1');
    const events = await db.query<{ component: string }>('SELECT component FROM risk_score_events WHERE customer_id = $1', ['cus_r1']);
    expect(events.map((r) => r.component).sort()).toEqual(['alert:alt_r1', 'onboarding']);
    expect((await db.query<{ score: number }>('SELECT score FROM risk_scores WHERE customer_id = $1', ['cus_r1']))[0]!.score).toBe(50);

    await db.close();
  });
});

describe('setRiskOverride', () => {
  it('sets the target score and a later recompute with no other change carries it forward', async () => {
    const db = await freshDb();
    await insertCustomers(db, [customer('cus_r2', 'low')]);
    await recomputeRisk(db, 'cus_r2'); // score = 10 (onboarding low)

    await setRiskOverride(db, 'cus_r2', 80, 'manual bump');
    expect((await db.query<{ score: number }>('SELECT score FROM risk_scores WHERE customer_id = $1', ['cus_r2']))[0]!.score).toBe(80);
    expect(
      await db.query(`SELECT 1 FROM audit_events WHERE entity = 'customer' AND entity_id = $1 AND action = 'risk_override'`, ['cus_r2']),
    ).toHaveLength(1);

    const eventsBefore = await db.query('SELECT 1 FROM risk_score_events WHERE customer_id = $1', ['cus_r2']);
    await recomputeRisk(db, 'cus_r2'); // nothing else changed: override is preserved, nothing new written
    const eventsAfter = await db.query('SELECT 1 FROM risk_score_events WHERE customer_id = $1', ['cus_r2']);
    expect(eventsAfter).toHaveLength(eventsBefore.length);
    expect((await db.query<{ score: number }>('SELECT score FROM risk_scores WHERE customer_id = $1', ['cus_r2']))[0]!.score).toBe(80);

    await db.close();
  });
});
