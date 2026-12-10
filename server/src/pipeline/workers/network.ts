// Detects whether a customer's device/phone identifier neighborhood is a mule ring and, if so,
// persists the cluster and raises one mule_network alert per member. See src/network/detect.ts
// for the pure graph walk + feature scoring this wraps.
import { upsertAlert } from '../../alerts/service.js';
import { loadActiveRuleVersion, loadTransactions } from '../../db/repo.js';
import { findClusterOverHistory, MulePolicyConfig, type ClusterFeatures } from '../../network/detect.js';
import type { NetworkPayload, Worker } from '../queue.js';

const RULE_ID = 'mule_network';
const WINDOW_MS = 72 * 3_600_000;

export const networkWorker: Worker = async (payload: NetworkPayload, ctx) => {
  const { customerId } = payload;

  // Connected component via shared device/phone hashes (mirrors findCluster's own edge rule);
  // depth bound here is one looser than findCluster's so the pure function always sees the whole
  // neighborhood it needs, not a pre-truncated slice of it.
  const component = await ctx.db.query<{ customer_id: string }>(
    `WITH RECURSIVE component(customer_id, depth) AS (
       SELECT $1::text, 0
       UNION
       SELECT ci2.customer_id, component.depth + 1
       FROM component
       JOIN customer_identifiers ci1 ON ci1.customer_id = component.customer_id AND ci1.type IN ('device','phone')
       JOIN customer_identifiers ci2 ON ci2.type = ci1.type AND ci2.value_hash = ci1.value_hash AND ci2.customer_id <> ci1.customer_id
       WHERE component.depth < 4
     )
     SELECT DISTINCT customer_id FROM component
     LIMIT 50 -- hub guard: a shared device/phone must not fan out unbounded (findCluster caps members at 20)
    `,
    [customerId],
  );
  const memberIds = component.map((r) => r.customer_id);
  if (memberIds.length < 2) return; // seed has no network at all

  const identifierRows = await ctx.db.query<{ customer_id: string; type: 'device' | 'phone' | 'address'; value_hash: string }>(
    `SELECT customer_id, type, value_hash FROM customer_identifiers WHERE customer_id = ANY($1::text[])`,
    [memberIds],
  );
  const identifiers = identifierRows.map((r) => ({ customerId: r.customer_id, type: r.type, valueHash: r.value_hash }));
  const transactions = (await Promise.all(memberIds.map((id) => loadTransactions(ctx.db, id)))).flat();
  if (transactions.length === 0) return;

  const ruleVersion = await loadActiveRuleVersion(ctx.db, RULE_ID);
  if (!ruleVersion) throw new Error(`network: no active rule_versions row for '${RULE_ID}'`);
  const policy = MulePolicyConfig.parse(ruleVersion.config);

  // Scans the member's whole stored history for the window a live system would have caught (an
  // instant replay hands us everything at once, including activity well after the actual burst).
  const result = findClusterOverHistory(customerId, identifiers, transactions, policy);
  if (!result || !result.policyMet) return;
  const asOf = result.asOf;

  const existing = await ctx.db.query<{ status: string; features: ClusterFeatures }>(
    'SELECT status, features FROM network_clusters WHERE id = $1',
    [result.clusterId],
  );
  if (existing[0]?.status === 'dismissed') {
    const prev = existing[0].features;
    const forwardedClose = Math.abs(prev.forwardedShare - result.features.forwardedShare) <= 0.05;
    const sendersClose =
      prev.distinctInboundSenders === 0
        ? result.features.distinctInboundSenders === 0
        : Math.abs(result.features.distinctInboundSenders - prev.distinctInboundSenders) <= 0.2 * prev.distinctInboundSenders;
    // Volume and beneficiary growth also count as material change, so a dismissed ring can't scale up unseen.
    const inflowClose = Math.abs(result.features.inflowMinor - prev.inflowMinor) <= 0.5 * Math.max(prev.inflowMinor, 1);
    const beneficiariesSame = result.features.distinctBeneficiaries <= prev.distinctBeneficiaries;
    if (forwardedClose && sendersClose && inflowClose && beneficiariesSame) {
      await ctx.db.query(
        `INSERT INTO audit_events (entity, entity_id, actor, action, details) VALUES ('network_cluster', $1, 'agent', 'cluster_dismissed_skip', $2)`,
        [result.clusterId, JSON.stringify({ features: result.features })],
      );
      return;
    }
  }

  await ctx.db.transaction(async (tx) => {
    await tx.query(
      `INSERT INTO network_clusters (id, features, policy_version, status) VALUES ($1, $2, 1, 'suspected')
       ON CONFLICT (id) DO UPDATE SET features = EXCLUDED.features, policy_version = EXCLUDED.policy_version, status = 'suspected'`,
      [result.clusterId, JSON.stringify(result.features)],
    );
    for (const member of result.members) {
      await tx.query(`INSERT INTO cluster_members (cluster_id, customer_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [result.clusterId, member]);
    }
    await tx.query(
      `INSERT INTO audit_events (entity, entity_id, actor, action, details) VALUES ('network_cluster', $1, 'agent', 'cluster_detected', $2)`,
      [result.clusterId, JSON.stringify({ members: result.members, features: result.features })],
    );
  });

  const windowStart = new Date(new Date(asOf).getTime() - WINDOW_MS).toISOString();
  const byMember = new Map<string, typeof transactions>();
  for (const t of transactions) {
    const list = byMember.get(t.customerId) ?? [];
    list.push(t);
    byMember.set(t.customerId, list);
  }
  for (const member of result.members) {
    const memberTxIds = (byMember.get(member) ?? []).filter((t) => t.occurredAt > windowStart && t.occurredAt <= asOf).map((t) => t.id);
    await upsertAlert(ctx.db, ctx.queue, {
      ruleId: 'mule_network',
      ruleVersion: ruleVersion.version,
      customerId: member,
      severity: 'high',
      clusterId: result.clusterId,
      dedupeKey: `mule_network:v1:${member}:${result.clusterId}`,
      transactionIds: memberTxIds,
      summary:
        `Member of a suspected mule network (${result.features.members} linked accounts, ` +
        `${(result.features.forwardedShare * 100).toFixed(0)}% forwarded to ${result.features.distinctBeneficiaries} recipient(s))`,
      evidence: {
        members: result.features.members,
        distinctInboundSenders: result.features.distinctInboundSenders,
        inflowMinor: result.features.inflowMinor,
        forwardedMinor: result.features.forwardedMinor,
        forwardedShare: result.features.forwardedShare,
        distinctBeneficiaries: result.features.distinctBeneficiaries,
        sharedIdentifierTypes: result.features.sharedIdentifierTypes.join(','),
      },
    });
  }
};
