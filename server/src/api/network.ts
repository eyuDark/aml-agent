// Risk score + network cluster endpoints (M9). Unauthenticated by design (single officer; see README).
import { Router } from 'express';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import { setRiskOverride } from '../risk/service.js';
import type { ApiError, ClusterView, RiskView } from './contract.js';

function toIso(v: Date | string): string {
  return v instanceof Date ? v.toISOString() : new Date(v).toISOString();
}

function badRequest(res: import('express').Response, err: z.ZodError): void {
  res.status(400).json({ error: err.issues[0]?.message ?? 'invalid request body' } satisfies ApiError);
}

// shortcut: the app only ever moves USDC (Circle webhook), so payment edges are always labelled
// in USDC regardless of the transaction's currency column; revisit if a non-USDC rail is added.
function formatUsdc(amountMinor: number): string {
  return `${(amountMinor / 1e6).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USDC`;
}

const RiskOverrideSchema = z.object({
  score: z.number().int().min(0).max(100),
  note: z.string().min(5),
});

const ClusterDecisionSchema = z.object({
  action: z.enum(['confirm', 'dismiss']),
  note: z.string().min(5),
});

export function createNetworkRouter(db: Db): Router {
  const router = Router();

  router.get('/api/customers/:id/risk', async (req, res) => {
    const customerId = req.params.id!;
    const rows = await db.query<{ customer_id: string; score: number; weights_version: number; updated_at: Date | string }>(
      'SELECT customer_id, score, weights_version, updated_at FROM risk_scores WHERE customer_id = $1',
      [customerId],
    );
    const row = rows[0];
    if (!row) return res.status(404).json({ error: 'no risk score yet' } satisfies ApiError);

    const eventRows = await db.query<{ component: string; delta: number; evidence_ref: string | null; created_at: Date | string }>(
      'SELECT component, delta, evidence_ref, created_at FROM risk_score_events WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 50',
      [customerId],
    );

    const view: RiskView = {
      customerId: row.customer_id,
      score: row.score,
      weightsVersion: row.weights_version,
      updatedAt: toIso(row.updated_at),
      events: eventRows.map((e) => ({
        component: e.component,
        delta: e.delta,
        evidenceRef: e.evidence_ref,
        createdAt: toIso(e.created_at),
      })),
    };
    res.json(view);
  });

  router.post('/api/customers/:id/risk/override', async (req, res) => {
    const parsed = RiskOverrideSchema.safeParse(req.body);
    if (!parsed.success) return badRequest(res, parsed.error);
    const customerId = req.params.id!;
    await setRiskOverride(db, customerId, parsed.data.score, parsed.data.note);
    res.json({ ok: true });
  });

  router.get('/api/clusters/:id', async (req, res) => {
    const clusterId = req.params.id!;
    const clusterRows = await db.query<{
      id: string;
      features: Record<string, number | string | boolean>;
      policy_version: number;
      status: ClusterView['status'];
      detected_at: Date | string;
    }>('SELECT id, features, policy_version, status, detected_at FROM network_clusters WHERE id = $1', [clusterId]);
    const cluster = clusterRows[0];
    if (!cluster) return res.status(404).json({ error: 'cluster not found' } satisfies ApiError);

    const memberRows = await db.query<{ id: string; name: string; risk_score: number | null }>(
      `SELECT c.id, c.name, rs.score AS risk_score
       FROM cluster_members cm JOIN customers c ON c.id = cm.customer_id
       LEFT JOIN risk_scores rs ON rs.customer_id = c.id
       WHERE cm.cluster_id = $1`,
      [clusterId],
    );
    const memberIds = memberRows.map((m) => m.id);

    const nodes: ClusterView['nodes'] = memberRows.map((m) => ({ id: m.id, label: m.name, kind: 'customer', riskScore: m.risk_score }));
    const edges: ClusterView['edges'] = [];

    if (memberIds.length > 0) {
      const memberPlaceholders = memberIds.map((_, i) => `$${i + 1}`).join(',');

      // Identifier edges: shared (type, value_hash) between two members, one edge per shared pair+type.
      const idRows = await db.query<{ customer_id: string; type: string; value_hash: string }>(
        `SELECT customer_id, type, value_hash FROM customer_identifiers WHERE customer_id IN (${memberPlaceholders})`,
        memberIds,
      );
      const byTypeHash = new Map<string, Set<string>>();
      for (const r of idRows) {
        const key = `${r.type}:${r.value_hash}`;
        const set = byTypeHash.get(key) ?? new Set<string>();
        set.add(r.customer_id);
        byTypeHash.set(key, set);
      }
      const seenPairs = new Set<string>();
      for (const key of byTypeHash.keys()) {
        const type = key.slice(0, key.indexOf(':'));
        const custIds = [...byTypeHash.get(key)!];
        for (let i = 0; i < custIds.length; i++) {
          for (let j = i + 1; j < custIds.length; j++) {
            const [a, b] = [custIds[i]!, custIds[j]!].sort() as [string, string];
            const pairKey = `${type}:${a}:${b}`;
            if (seenPairs.has(pairKey)) continue;
            seenPairs.add(pairKey);
            edges.push({ source: a, target: b, kind: 'identifier', label: type });
          }
        }
      }

      // Counterparty nodes + payment edges: transactions in the 72h before the cluster was detected.
      const detectedAt = cluster.detected_at instanceof Date ? cluster.detected_at : new Date(cluster.detected_at);
      const windowStart = new Date(detectedAt.getTime() - 72 * 3600 * 1000);
      const txRows = await db.query<{ customer_id: string; counterparty_name: string; amount_minor: number }>(
        `SELECT customer_id, counterparty_name, amount_minor FROM transactions
         WHERE customer_id IN (${memberPlaceholders}) AND occurred_at >= $${memberIds.length + 1} AND occurred_at < $${memberIds.length + 2}`,
        [...memberIds, windowStart.toISOString(), detectedAt.toISOString()],
      );

      const byCounterparty = new Map<string, { total: number; byMember: Map<string, number> }>();
      for (const t of txRows) {
        const entry = byCounterparty.get(t.counterparty_name) ?? { total: 0, byMember: new Map<string, number>() };
        entry.total += t.amount_minor;
        entry.byMember.set(t.customer_id, (entry.byMember.get(t.customer_id) ?? 0) + t.amount_minor);
        byCounterparty.set(t.counterparty_name, entry);
      }
      const topCounterparties = [...byCounterparty.entries()].sort((a, b) => b[1].total - a[1].total).slice(0, 30);

      for (const [name, entry] of topCounterparties) {
        const cpId = `cp:${name}`;
        nodes.push({ id: cpId, label: name, kind: 'counterparty', riskScore: null });
        for (const [memberId, amount] of entry.byMember) {
          edges.push({ source: memberId, target: cpId, kind: 'payment', amountMinor: amount, label: formatUsdc(amount) });
        }
      }
    }

    const view: ClusterView = {
      id: cluster.id,
      status: cluster.status,
      policyVersion: cluster.policy_version,
      detectedAt: toIso(cluster.detected_at),
      features: cluster.features,
      nodes,
      edges,
    };
    res.json(view);
  });

  router.post('/api/clusters/:id/decision', async (req, res) => {
    const parsed = ClusterDecisionSchema.safeParse(req.body);
    if (!parsed.success) return badRequest(res, parsed.error);
    const { action, note } = parsed.data;
    const clusterId = req.params.id!;
    const newStatus = action === 'confirm' ? 'confirmed' : 'dismissed';

    const rows = await db.query<{ status: ClusterView['status']; features: Record<string, unknown> }>(
      'SELECT status, features FROM network_clusters WHERE id = $1',
      [clusterId],
    );
    const row = rows[0];
    if (!row) return res.status(404).json({ error: 'cluster not found' } satisfies ApiError);
    if (row.status === newStatus) {
      return res.status(409).json({ error: `cluster is already ${newStatus}` } satisfies ApiError);
    }

    await db.transaction(async (tx) => {
      await tx.query('UPDATE network_clusters SET status = $1 WHERE id = $2', [newStatus, clusterId]);
      await tx.query(
        `INSERT INTO audit_events (entity, entity_id, actor, action, details)
         VALUES ('cluster', $1, 'officer', $2, $3)`,
        [clusterId, action === 'confirm' ? 'cluster_confirmed' : 'cluster_dismissed', JSON.stringify({ note, features: row.features })],
      );
    });

    res.json({ ok: true });
  });

  return router;
}
