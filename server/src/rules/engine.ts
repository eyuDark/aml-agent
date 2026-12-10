// Runs every transaction rule for one customer. Single-account rules only; the mule-network
// rule (network/) and potential sanctions matches (screening/) produce their own candidates.
import type { AlertCandidate, Customer, Transaction } from '../domain/types.js';
import { DEFAULT_RULE_CONFIGS, type RuleConfigs } from './config.js';
import { rapidPassThrough, structuring, velocitySpike } from './rules.js';

export interface EvaluateOptions {
  /** Only consider history at or before this instant (replay / point-in-time evaluation). */
  asOf?: string;
}

export function evaluateCustomer(
  customer: Customer,
  history: Transaction[],
  configs: RuleConfigs = DEFAULT_RULE_CONFIGS,
  opts: EvaluateOptions = {},
): AlertCandidate[] {
  const mine = history.filter((t) => t.customerId === customer.id && (!opts.asOf || t.occurredAt <= opts.asOf));
  return [
    ...structuring(customer, mine, configs.structuring.config, configs.structuring.version),
    ...velocitySpike(customer, mine, configs.velocity_spike.config, configs.velocity_spike.version),
    ...rapidPassThrough(customer, mine, configs.rapid_pass_through.config, configs.rapid_pass_through.version),
  ];
}

/** Batch evaluation over a whole dataset, grouped by customer. */
export function evaluateAll(customers: Customer[], transactions: Transaction[], configs: RuleConfigs = DEFAULT_RULE_CONFIGS): AlertCandidate[] {
  const byCustomer = new Map<string, Transaction[]>();
  for (const t of transactions) {
    const list = byCustomer.get(t.customerId) ?? [];
    list.push(t);
    byCustomer.set(t.customerId, list);
  }
  return customers.flatMap((c) => evaluateCustomer(c, byCustomer.get(c.id) ?? [], configs));
}
