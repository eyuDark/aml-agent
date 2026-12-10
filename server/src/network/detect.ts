// Mule-ring detection: pure graph walk + feature computation over a customer's device/phone
// identifier neighborhood. No I/O; the caller (pipeline/workers/network.ts) loads the identifiers
// and transactions this needs and persists what comes out.
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { CustomerIdentifier, Transaction } from '../domain/types.js';

export const MulePolicyConfig = z.object({
  minMembers: z.number().int().positive(),
  minSenders: z.number().int().positive(),
  minForwardedShare: z.number().min(0).max(1),
  maxBeneficiaries: z.number().int().nonnegative(),
});
export type MulePolicyConfig = z.infer<typeof MulePolicyConfig>;

export const DEFAULT_MULE_POLICY: MulePolicyConfig = {
  minMembers: 3,
  minSenders: 10,
  minForwardedShare: 0.8,
  maxBeneficiaries: 2,
};

/** Structural bounds on the graph walk itself; not part of the tunable policy config. */
const MAX_DEPTH = 3;
const MAX_MEMBERS = 20;
const WINDOW_MS = 72 * 3_600_000;
/** Identifier types that link two customers into one network; 'address' never forms an edge. */
const LINK_TYPES = new Set(['device', 'phone']);

export interface ClusterFeatures {
  members: number;
  distinctInboundSenders: number;
  inflowMinor: number;
  forwardedMinor: number;
  forwardedShare: number;
  distinctBeneficiaries: number;
  sharedIdentifierTypes: string[];
}

export interface FindClusterResult {
  clusterId: string;
  members: string[];
  features: ClusterFeatures;
  policyMet: boolean;
  reasons: string[];
}

/**
 * findCluster checks one fixed 72h-ending-`asOf` window; a caller that only has a full
 * transaction history (an instant replay, a backtest, a dataset evaluation) doesn't know in
 * advance which moment would have triggered it in a live, as-each-transaction-arrives system.
 * This tries every distinct transaction timestamp as `asOf` (ascending) and returns the first
 * that meets policy, or the last one tried otherwise. Membership doesn't depend on `asOf`, so a
 * null result at the first candidate ends the search immediately.
 */
const MAX_HISTORY_WINDOWS = 500;

export function findClusterOverHistory(
  seedCustomerId: string,
  identifiers: CustomerIdentifier[],
  transactions: Transaction[],
  policy: MulePolicyConfig = DEFAULT_MULE_POLICY,
): (FindClusterResult & { asOf: string }) | null {
  // Forwarding is what the policy measures, so only windows ending at an outbound payment can newly
  // meet it; capped so a long history can't make one network job do unbounded work.
  const candidates = [...new Set(transactions.filter((t) => t.direction === 'out').map((t) => t.occurredAt))].sort().slice(-MAX_HISTORY_WINDOWS);
  let last: (FindClusterResult & { asOf: string }) | null = null;
  for (const asOf of candidates) {
    const result = findCluster(seedCustomerId, identifiers, transactions, asOf, policy);
    if (!result) return null; // membership doesn't depend on asOf: no network at any point in history
    last = { ...result, asOf };
    if (result.policyMet) return last;
  }
  return last;
}

export function clusterId(members: string[]): string {
  const sorted = [...members].sort();
  return `clu_${createHash('sha256').update(sorted.join(',')).digest('hex').slice(0, 16)}`;
}

/**
 * BFS from seedCustomerId over shared device/phone identifiers (depth <= 3, <= 20 members), then
 * scores the resulting group against `policy` using activity in the 72h window ending `asOf`.
 * Returns null only when the seed has no network at all (nobody to link it to).
 */
export function findCluster(
  seedCustomerId: string,
  identifiers: CustomerIdentifier[],
  transactions: Transaction[],
  asOf: string,
  policy: MulePolicyConfig = DEFAULT_MULE_POLICY,
): FindClusterResult | null {
  MulePolicyConfig.parse(policy);

  const byHash = new Map<string, Set<string>>();
  const idsByCustomer = new Map<string, CustomerIdentifier[]>();
  for (const id of identifiers) {
    if (!LINK_TYPES.has(id.type)) continue;
    const key = `${id.type}:${id.valueHash}`;
    const set = byHash.get(key) ?? new Set<string>();
    set.add(id.customerId);
    byHash.set(key, set);
    const list = idsByCustomer.get(id.customerId) ?? [];
    list.push(id);
    idsByCustomer.set(id.customerId, list);
  }

  const members = new Set<string>([seedCustomerId]);
  const edgeTypes = new Set<string>();
  let frontier = [seedCustomerId];
  for (let depth = 0; depth < MAX_DEPTH && members.size < MAX_MEMBERS && frontier.length > 0; depth++) {
    const next: string[] = [];
    outer: for (const cur of frontier) {
      for (const id of idsByCustomer.get(cur) ?? []) {
        for (const other of byHash.get(`${id.type}:${id.valueHash}`) ?? []) {
          if (other === cur) continue;
          edgeTypes.add(id.type);
          if (!members.has(other)) {
            members.add(other);
            next.push(other);
            if (members.size >= MAX_MEMBERS) break outer;
          }
        }
      }
    }
    frontier = next;
  }

  if (members.size < 2) return null; // seed has no network to speak of

  const windowStart = new Date(new Date(asOf).getTime() - WINDOW_MS).toISOString();
  const inWindow = transactions.filter((t) => members.has(t.customerId) && t.occurredAt > windowStart && t.occurredAt <= asOf);

  // A payment key shared by two members (both legs settle within our own customer base) is an
  // intra-cluster transfer, not inflow from, or forwarding to, the outside world.
  const paymentKeyMembers = new Map<string, Set<string>>();
  for (const t of inWindow) {
    const set = paymentKeyMembers.get(t.paymentKey) ?? new Set<string>();
    set.add(t.customerId);
    paymentKeyMembers.set(t.paymentKey, set);
  }
  const counterpartyIsMember = (t: Transaction): boolean => {
    const set = paymentKeyMembers.get(t.paymentKey);
    if (!set) return false;
    for (const id of set) if (id !== t.customerId) return true;
    return false;
  };

  const inboundSenders = new Set<string>();
  const beneficiaries = new Set<string>();
  let inflowMinor = 0;
  let forwardedMinor = 0;
  for (const t of inWindow) {
    if (counterpartyIsMember(t)) continue;
    const counterparty = `${t.counterpartyName}|${t.counterpartyAddress}`;
    if (t.direction === 'in') {
      inboundSenders.add(counterparty);
      inflowMinor += t.amountMinor;
    } else {
      forwardedMinor += t.amountMinor;
      beneficiaries.add(counterparty);
    }
  }
  const forwardedShare = inflowMinor > 0 ? forwardedMinor / inflowMinor : 0;

  const reasons: string[] = [];
  if (members.size < policy.minMembers) reasons.push(`members ${members.size} < ${policy.minMembers}`);
  if (inboundSenders.size < policy.minSenders) reasons.push(`distinctInboundSenders ${inboundSenders.size} < ${policy.minSenders}`);
  if (forwardedShare < policy.minForwardedShare) reasons.push(`forwardedShare ${forwardedShare.toFixed(2)} < ${policy.minForwardedShare}`);
  if (beneficiaries.size > policy.maxBeneficiaries) reasons.push(`distinctBeneficiaries ${beneficiaries.size} > ${policy.maxBeneficiaries}`);

  const members_ = [...members].sort();
  return {
    clusterId: clusterId(members_),
    members: members_,
    features: {
      members: members.size,
      distinctInboundSenders: inboundSenders.size,
      inflowMinor,
      forwardedMinor,
      forwardedShare,
      distinctBeneficiaries: beneficiaries.size,
      sharedIdentifierTypes: [...edgeTypes].sort(),
    },
    policyMet: reasons.length === 0,
    reasons,
  };
}
