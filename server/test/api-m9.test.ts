import { describe, expect, it } from 'vitest';
import { migrate, openPglite, type Db } from '../src/db/index.js';
import type { JobQueue } from '../src/pipeline/queue.js';
import { createApp } from '../src/api/app.js';
import type { ClusterView, RiskView } from '../src/api/contract.js';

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

async function seedCustomer(db: Db, id: string, name = `Customer ${id}`): Promise<void> {
  await db.query(
    `INSERT INTO customers (id, name, segment, wallet_address, onboarding_risk, expected_monthly_volume_minor)
     VALUES ($1, $2, 'salaried', $3, 'low', 1000000)`,
    [id, name, `0x${id}`],
  );
}

async function seedTransaction(
  db: Db,
  opts: { id: string; customerId: string; counterpartyName: string; amountMinor: number; occurredAt: string },
): Promise<void> {
  await db.query(
    `INSERT INTO transactions (id, provider, payment_key, customer_id, direction, counterparty_name, counterparty_address,
       amount_minor, fee_minor, currency, status, status_rank, occurred_at)
     VALUES ($1, 'replay', $1, $2, 'out', $3, '0xcp', $4, 0, 'USDC', 'complete', 6, $5)`,
    [opts.id, opts.customerId, opts.counterpartyName, opts.amountMinor, opts.occurredAt],
  );
}

describe('GET /api/customers/:id/risk', () => {
  it('404s when no risk score exists', async () => {
    const db = await freshDb();
    await seedCustomer(db, 'cus_1');
    const { baseUrl } = await listen(db);
    const res = await fetch(`${baseUrl}/api/customers/cus_1/risk`);
    expect(res.status).toBe(404);
    expect((await res.json()).error).toMatch(/no risk score/);
  });

  it('returns score + recent events, newest first', async () => {
    const db = await freshDb();
    await seedCustomer(db, 'cus_1');
    await db.query(`INSERT INTO risk_scores (customer_id, score, weights_version) VALUES ('cus_1', 72, 3)`);
    await db.query(
      `INSERT INTO risk_score_events (customer_id, component, delta, evidence_ref, created_at)
       VALUES ('cus_1', 'velocity', 10, 'alt_1', now() - interval '2 hours'),
              ('cus_1', 'network', 5, NULL, now() - interval '1 hour')`,
    );
    const { baseUrl } = await listen(db);
    const res = await fetch(`${baseUrl}/api/customers/cus_1/risk`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as RiskView;
    expect(body.score).toBe(72);
    expect(body.weightsVersion).toBe(3);
    expect(body.events.map((e) => e.component)).toEqual(['network', 'velocity']);
    expect(body.events[0]!.evidenceRef).toBeNull();
  });
});

describe('POST /api/customers/:id/risk/override', () => {
  it('rejects an out-of-range score', async () => {
    const db = await freshDb();
    await seedCustomer(db, 'cus_1');
    const { baseUrl } = await listen(db);
    const res = await fetch(`${baseUrl}/api/customers/cus_1/risk/override`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ score: 150, note: 'manual review ok' }),
    });
    expect(res.status).toBe(400);
  });

  it('rejects a short note', async () => {
    const db = await freshDb();
    await seedCustomer(db, 'cus_1');
    const { baseUrl } = await listen(db);
    const res = await fetch(`${baseUrl}/api/customers/cus_1/risk/override`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ score: 80, note: 'hi' }),
    });
    expect(res.status).toBe(400);
  });

  it('sets the score via setRiskOverride and is visible on the GET', async () => {
    const db = await freshDb();
    await seedCustomer(db, 'cus_1');
    const { baseUrl } = await listen(db);
    const res = await fetch(`${baseUrl}/api/customers/cus_1/risk/override`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ score: 90, note: 'officer manual override' }),
    });
    expect(res.status).toBe(200);
    const getRes = await fetch(`${baseUrl}/api/customers/cus_1/risk`);
    const body = (await getRes.json()) as RiskView;
    expect(body.score).toBe(90);
  });
});

describe('GET /api/clusters/:id', () => {
  it('404s when the cluster does not exist', async () => {
    const db = await freshDb();
    const { baseUrl } = await listen(db);
    const res = await fetch(`${baseUrl}/api/clusters/clu_missing`);
    expect(res.status).toBe(404);
  });

  it('builds nodes for members + counterparties and edges for identifiers + payments', async () => {
    const db = await freshDb();
    await seedCustomer(db, 'cus_1', 'Alice');
    await seedCustomer(db, 'cus_2', 'Bob');
    const detectedAt = new Date('2026-01-10T00:00:00Z');
    await db.query(
      `INSERT INTO network_clusters (id, features, policy_version, status, detected_at)
       VALUES ('clu_1', '{"score": 0.9}'::jsonb, 1, 'suspected', $1)`,
      [detectedAt.toISOString()],
    );
    await db.query(`INSERT INTO cluster_members (cluster_id, customer_id) VALUES ('clu_1', 'cus_1'), ('clu_1', 'cus_2')`);
    await db.query(`INSERT INTO risk_scores (customer_id, score, weights_version) VALUES ('cus_1', 80, 1)`);
    // shared device identifier between the two members
    await db.query(
      `INSERT INTO customer_identifiers (customer_id, type, value_hash) VALUES ('cus_1', 'device', 'h1'), ('cus_2', 'device', 'h1')`,
    );
    // in-window transactions to a shared counterparty from both members
    await seedTransaction(db, {
      id: 'tx_1',
      customerId: 'cus_1',
      counterpartyName: 'Shell Co',
      amountMinor: 5_000_000,
      occurredAt: new Date(detectedAt.getTime() - 60 * 3600 * 1000).toISOString(),
    });
    await seedTransaction(db, {
      id: 'tx_2',
      customerId: 'cus_2',
      counterpartyName: 'Shell Co',
      amountMinor: 3_000_000,
      occurredAt: new Date(detectedAt.getTime() - 10 * 3600 * 1000).toISOString(),
    });
    // outside the 72h window: must be excluded
    await seedTransaction(db, {
      id: 'tx_3',
      customerId: 'cus_1',
      counterpartyName: 'Old Shop',
      amountMinor: 1_000_000,
      occurredAt: new Date(detectedAt.getTime() - 100 * 3600 * 1000).toISOString(),
    });

    const { baseUrl } = await listen(db);
    const res = await fetch(`${baseUrl}/api/clusters/clu_1`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as ClusterView;

    const memberNodes = body.nodes.filter((n) => n.kind === 'customer');
    expect(memberNodes).toHaveLength(2);
    expect(memberNodes.find((n) => n.id === 'cus_1')?.riskScore).toBe(80);
    expect(memberNodes.find((n) => n.id === 'cus_2')?.riskScore).toBeNull();

    const cpNodes = body.nodes.filter((n) => n.kind === 'counterparty');
    expect(cpNodes.map((n) => n.label)).toEqual(['Shell Co']); // Old Shop excluded (outside window)

    const identifierEdges = body.edges.filter((e) => e.kind === 'identifier');
    expect(identifierEdges).toEqual([{ source: 'cus_1', target: 'cus_2', kind: 'identifier', label: 'device' }]);

    const paymentEdges = body.edges.filter((e) => e.kind === 'payment');
    expect(paymentEdges).toHaveLength(2);
    const total = paymentEdges.reduce((sum, e) => sum + (e.amountMinor ?? 0), 0);
    expect(total).toBe(8_000_000);
  });
});

describe('POST /api/clusters/:id/decision', () => {
  async function seedCluster(db: Db, status: 'suspected' | 'confirmed' | 'dismissed' = 'suspected') {
    await db.query(
      `INSERT INTO network_clusters (id, features, policy_version, status) VALUES ('clu_1', '{"score": 0.5}'::jsonb, 1, $1)`,
      [status],
    );
  }

  it('404s when the cluster does not exist', async () => {
    const db = await freshDb();
    const { baseUrl } = await listen(db);
    const res = await fetch(`${baseUrl}/api/clusters/clu_missing/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'confirm', note: 'looks linked' }),
    });
    expect(res.status).toBe(404);
  });

  it('rejects a short note', async () => {
    const db = await freshDb();
    await seedCluster(db);
    const { baseUrl } = await listen(db);
    const res = await fetch(`${baseUrl}/api/clusters/clu_1/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'confirm', note: 'no' }),
    });
    expect(res.status).toBe(400);
  });

  it('confirms, audits with the features snapshot, and 409s on a repeat confirm', async () => {
    const db = await freshDb();
    await seedCluster(db);
    const { baseUrl } = await listen(db);
    const res = await fetch(`${baseUrl}/api/clusters/clu_1/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'confirm', note: 'confirmed by officer' }),
    });
    expect(res.status).toBe(200);

    const rows = await db.query<{ status: string }>(`SELECT status FROM network_clusters WHERE id = 'clu_1'`);
    expect(rows[0]!.status).toBe('confirmed');

    const audit = await db.query<{ action: string; details: { note: string; features: unknown } }>(
      `SELECT action, details FROM audit_events WHERE entity = 'cluster' AND entity_id = 'clu_1'`,
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]!.action).toBe('cluster_confirmed');
    expect(audit[0]!.details.note).toBe('confirmed by officer');
    expect(audit[0]!.details.features).toEqual({ score: 0.5 });

    const repeat = await fetch(`${baseUrl}/api/clusters/clu_1/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'confirm', note: 'confirmed again' }),
    });
    expect(repeat.status).toBe(409);
  });

  it('dismisses a cluster', async () => {
    const db = await freshDb();
    await seedCluster(db);
    const { baseUrl } = await listen(db);
    const res = await fetch(`${baseUrl}/api/clusters/clu_1/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'dismiss', note: 'false positive' }),
    });
    expect(res.status).toBe(200);
    const rows = await db.query<{ status: string }>(`SELECT status FROM network_clusters WHERE id = 'clu_1'`);
    expect(rows[0]!.status).toBe('dismissed');
  });
});
