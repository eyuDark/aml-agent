import { describe, expect, it } from 'vitest';
import { migrate, openPglite, type Db } from '../src/db/index.js';
import { insertTransactions } from '../src/db/repo.js';
import { seedDatabase } from '../src/db/seed.js';
import { generateDataset } from '../src/synthetic/generate.js';
import { clusterId, DEFAULT_MULE_POLICY, findCluster, findClusterOverHistory } from '../src/network/detect.js';
import { networkWorker } from '../src/pipeline/workers/network.js';
import { InProcessQueue } from '../src/pipeline/in-process.js';
import { registerWorkers } from '../src/pipeline/workers/index.js';
import { FakeInvestigator } from '../src/ai/fake.js';
import { replayTransactions } from '../src/ingest/replay.js';
import type { CustomerIdentifier } from '../src/domain/types.js';

async function freshDb(): Promise<Db> {
  const db = await openPglite();
  await migrate(db);
  return db;
}

const ds = generateDataset();
const ring = ds.labels.find((l) => l.scenario === 'mule_ring')!;
const family = ds.labels.find((l) => l.scenario === 'family_cluster')!;

describe('findCluster (pure)', () => {
  it('finds the planted mule ring and meets policy', () => {
    const ringTxs = ds.transactions.filter((t) => ring.customerIds.includes(t.customerId));
    const result = findClusterOverHistory(ring.customerIds[0]!, ds.identifiers, ringTxs, DEFAULT_MULE_POLICY);
    expect(result).not.toBeNull();
    expect(new Set(result!.members)).toEqual(new Set(ring.customerIds));
    expect(result!.policyMet).toBe(true);
    expect(result!.reasons).toEqual([]);
    expect(result!.features.forwardedShare).toBeGreaterThanOrEqual(0.8);
    expect(result!.features.distinctBeneficiaries).toBeLessThanOrEqual(2);
    expect(result!.features.distinctInboundSenders).toBeGreaterThanOrEqual(10);
  });

  it('finds the benign family cluster but it does not meet policy (low forwarded share)', () => {
    const famTxs = ds.transactions.filter((t) => family.customerIds.includes(t.customerId));
    // Over its whole history this family never meets policy at any point, so
    // findClusterOverHistory falls back to its last-tried (also non-policyMet) window.
    const result = findClusterOverHistory(family.customerIds[0]!, ds.identifiers, famTxs, DEFAULT_MULE_POLICY);
    expect(result).not.toBeNull();
    expect(new Set(result!.members)).toEqual(new Set(family.customerIds));
    expect(result!.policyMet).toBe(false);
    expect(result!.features.forwardedShare).toBeLessThan(0.8);
  });

  it('returns null for a customer with no shared identifiers', () => {
    const lone = ds.customers.find((c) => !ds.identifiers.some((i) => i.customerId === c.id && ds.identifiers.some((j) => j.customerId !== c.id && j.type === i.type && j.valueHash === i.valueHash)))!;
    expect(findCluster(lone.id, ds.identifiers, ds.transactions, ds.periodEnd, DEFAULT_MULE_POLICY)).toBeNull();
  });

  it('caps BFS depth at 3 hops on a path graph', () => {
    // c0 - c1 - c2 - c3 - c4 - c5, each edge its own device hash: c4 is the 4th hop, out of reach.
    const identifiers: CustomerIdentifier[] = [];
    for (let i = 0; i < 5; i++) {
      identifiers.push({ customerId: `c${i}`, type: 'device', valueHash: `edge${i}` });
      identifiers.push({ customerId: `c${i + 1}`, type: 'device', valueHash: `edge${i}` });
    }
    const result = findCluster('c0', identifiers, [], new Date().toISOString(), DEFAULT_MULE_POLICY);
    expect(result!.members).toEqual(['c0', 'c1', 'c2', 'c3']);
    expect(result!.members).not.toContain('c4');
  });

  it('caps cluster size at 20 members on a star graph', () => {
    const identifiers: CustomerIdentifier[] = [{ customerId: 'hub', type: 'device', valueHash: 'star' }];
    for (let i = 0; i < 30; i++) identifiers.push({ customerId: `leaf${i}`, type: 'device', valueHash: 'star' });
    const result = findCluster('hub', identifiers, [], new Date().toISOString(), DEFAULT_MULE_POLICY);
    expect(result!.members).toHaveLength(20);
  });
});

describe('network worker: dismissed cluster with unchanged features is not re-raised', () => {
  it('skips with an audit event and leaves the cluster dismissed', async () => {
    const db = await freshDb();
    await seedDatabase(db);
    const ringTxs = ds.transactions.filter((t) => ring.customerIds.includes(t.customerId));
    await insertTransactions(db, ringTxs);
    const queue = new InProcessQueue(db, { baseDelayMs: 1 });
    const ctx = { db, queue };

    await networkWorker({ customerId: ring.customerIds[0]! }, ctx);
    await queue.drain();

    const cid = clusterId(ring.customerIds);
    const alertsBefore = await db.query('SELECT 1 FROM alerts WHERE cluster_id = $1', [cid]);
    expect(alertsBefore).toHaveLength(3);

    await db.query(`UPDATE network_clusters SET status = 'dismissed' WHERE id = $1`, [cid]);

    await networkWorker({ customerId: ring.customerIds[0]! }, ctx);
    await queue.drain();

    const clusterRow = (await db.query<{ status: string }>('SELECT status FROM network_clusters WHERE id = $1', [cid]))[0]!;
    expect(clusterRow.status).toBe('dismissed');
    const skipAudit = await db.query(
      `SELECT 1 FROM audit_events WHERE entity = 'network_cluster' AND entity_id = $1 AND action = 'cluster_dismissed_skip'`,
      [cid],
    );
    expect(skipAudit.length).toBeGreaterThan(0);
    const alertsAfter = await db.query('SELECT 1 FROM alerts WHERE cluster_id = $1', [cid]);
    expect(alertsAfter).toHaveLength(3); // no re-raise

    await db.close();
  });
});

describe('full instant replay: mule ring', () => {
  it('escalates exactly the ring members, in one case, with a SAR draft', async () => {
    const db = await freshDb();
    await seedDatabase(db);
    const q = new InProcessQueue(db, { baseDelayMs: 1 });
    registerWorkers(q, { investigator: new FakeInvestigator() });
    await replayTransactions(db, q, ds.transactions, { mode: 'instant' });
    await q.drain();

    const muleAlerts = await db.query<{ customer_id: string; status: string; cluster_id: string | null }>(
      `SELECT customer_id, status, cluster_id FROM alerts WHERE rule_version_id = 'mule_network@1'`,
    );
    expect(new Set(muleAlerts.map((r) => r.customer_id))).toEqual(new Set(ring.customerIds));
    for (const row of muleAlerts) expect(row.status).toBe('escalated');

    const famAlerts = await db.query(
      `SELECT 1 FROM alerts WHERE customer_id = ANY($1::text[]) AND rule_version_id = 'mule_network@1'`,
      [family.customerIds],
    );
    expect(famAlerts).toHaveLength(0);

    const caseRows = await db.query<{ case_id: string }>(
      `SELECT DISTINCT ca.case_id FROM case_alerts ca JOIN alerts a ON a.id = ca.alert_id WHERE a.rule_version_id = 'mule_network@1'`,
    );
    expect(caseRows).toHaveLength(1);
    const caseRow = (
      await db.query<{ disposition: string; sar_draft: string | null }>('SELECT disposition, sar_draft FROM cases WHERE id = $1', [
        caseRows[0]!.case_id,
      ])
    )[0]!;
    expect(caseRow.disposition).toBe('escalated');
    expect(caseRow.sar_draft).toBeTruthy();

    await db.close();
  }, 120_000);
});
