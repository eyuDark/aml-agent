// Scores rule output against the labelled scenarios: recall on planted cases, false positives
// on everyone else. Used by the evaluate script, the tests and (later) backtesting.
import type { AlertCandidate, RuleId } from '../domain/types.js';
import type { Dataset } from '../synthetic/generate.js';

export const RULES_IN_ENGINE: RuleId[] = ['structuring', 'velocity_spike', 'rapid_pass_through'];
/** Every rule that now produces its own candidates somewhere (engine, network/, screening/),
 *  i.e. no longer a "pending module" placeholder in the evaluation report. */
export const RULES_IMPLEMENTED: RuleId[] = [...RULES_IN_ENGINE, 'mule_network', 'potential_sanctions_match'];

export interface ScenarioResult {
  scenario: string;
  customerId: string;
  expectedRules: RuleId[];
  firedRules: RuleId[];
  /** Expected rules this engine is responsible for that did not fire. */
  missed: RuleId[];
  /** Expected rules owned by modules not built yet (network, screening). */
  pendingModules: RuleId[];
}

export interface EvaluationReport {
  totalAlerts: number;
  alertsByRule: Record<string, number>;
  scenarios: ScenarioResult[];
  /** Planted (customer, rule) pairs the engine must catch, and how many it did. */
  recall: { expected: number; caught: number; value: number };
  /** Alerts on customers with no planted suspicious scenario. */
  falsePositives: { alerts: number; customers: string[]; benignCustomers: number; rate: number };
}

export function evaluate(ds: Dataset, alerts: AlertCandidate[], implementedRules: RuleId[] = RULES_IN_ENGINE): EvaluationReport {
  const firedBy = new Map<string, Set<RuleId>>();
  for (const a of alerts) {
    const s = firedBy.get(a.customerId) ?? new Set<RuleId>();
    s.add(a.ruleId);
    firedBy.set(a.customerId, s);
  }

  const scenarios: ScenarioResult[] = [];
  let expected = 0;
  let caught = 0;
  const flagged = new Set<string>(); // customers where some alert is expected
  for (const label of ds.labels) {
    for (const customerId of label.customerIds) {
      if (label.expectedRules.length > 0) flagged.add(customerId);
      const fired = [...(firedBy.get(customerId) ?? [])].sort();
      const own = label.expectedRules.filter((r) => implementedRules.includes(r));
      const missed = own.filter((r) => !fired.includes(r));
      expected += own.length;
      caught += own.length - missed.length;
      scenarios.push({
        scenario: label.scenario,
        customerId,
        expectedRules: label.expectedRules,
        firedRules: fired,
        missed,
        pendingModules: label.expectedRules.filter((r) => !implementedRules.includes(r)),
      });
    }
  }

  const fpAlerts = alerts.filter((a) => !flagged.has(a.customerId));
  const fpCustomers = [...new Set(fpAlerts.map((a) => a.customerId))].sort();
  const benign = ds.customers.filter((c) => !flagged.has(c.id)).length;
  const alertsByRule: Record<string, number> = {};
  for (const a of alerts) alertsByRule[a.ruleId] = (alertsByRule[a.ruleId] ?? 0) + 1;

  return {
    totalAlerts: alerts.length,
    alertsByRule,
    scenarios,
    recall: { expected, caught, value: expected ? caught / expected : 1 },
    falsePositives: { alerts: fpAlerts.length, customers: fpCustomers, benignCustomers: benign, rate: benign ? fpCustomers.length / benign : 0 },
  };
}
