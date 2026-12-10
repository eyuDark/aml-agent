// Runs the rules over the labelled synthetic dataset and prints recall and false positives.
import { generateDataset } from '../src/synthetic/generate.js';
import { evaluateAll } from '../src/rules/engine.js';
import { evaluate, RULES_IMPLEMENTED } from '../src/rules/evaluation.js';
import { findClusterOverHistory, DEFAULT_MULE_POLICY } from '../src/network/detect.js';
import { SyntheticWatchlistProvider } from '../src/screening/synthetic.js';
import { POTENTIAL_MATCH_THRESHOLD } from '../src/screening/provider.js';
import type { AlertCandidate, Transaction } from '../src/domain/types.js';

const ds = generateDataset();
const started = performance.now();

const engineAlerts = evaluateAll(ds.customers, ds.transactions);

// mule_network: pure, same findCluster the network worker uses, over the full dataset.
const muleAlerts: AlertCandidate[] = [];
const seenMuleMembers = new Set<string>();
for (const c of ds.customers) {
  if (seenMuleMembers.has(c.id)) continue;
  const result = findClusterOverHistory(c.id, ds.identifiers, ds.transactions, DEFAULT_MULE_POLICY);
  if (!result || !result.policyMet) continue;
  for (const member of result.members) {
    seenMuleMembers.add(member);
    muleAlerts.push({
      ruleId: 'mule_network',
      ruleVersion: 1,
      customerId: member,
      severity: 'high',
      clusterId: result.clusterId,
      dedupeKey: `mule_network:v1:${member}:${result.clusterId}`,
      transactionIds: [],
      summary: 'mule network member',
      evidence: {},
    });
  }
}

// potential_sanctions_match: same provider/threshold the screen worker uses, over each
// customer's outbound counterparties (own customers and wallet addresses are never screened).
const provider = new SyntheticWatchlistProvider();
const ownNames = new Set(ds.customers.map((c) => c.name));
const WALLET_ADDRESS_RE = /^0x[0-9a-f]{40}$/i;
const txByCustomer = new Map<string, Transaction[]>();
for (const t of ds.transactions) {
  const list = txByCustomer.get(t.customerId) ?? [];
  list.push(t);
  txByCustomer.set(t.customerId, list);
}
const sanctionsAlerts: AlertCandidate[] = [];
for (const c of ds.customers) {
  const names = new Set<string>();
  for (const t of txByCustomer.get(c.id) ?? []) {
    if (t.direction === 'out' && !WALLET_ADDRESS_RE.test(t.counterpartyName) && !ownNames.has(t.counterpartyName)) names.add(t.counterpartyName);
  }
  for (const name of names) {
    const screened = await provider.screen(name, 'person');
    if (screened.bestScore >= POTENTIAL_MATCH_THRESHOLD) {
      sanctionsAlerts.push({
        ruleId: 'potential_sanctions_match',
        ruleVersion: 1,
        customerId: c.id,
        severity: 'high',
        dedupeKey: `potential_sanctions_match:v1:${c.id}:${name}`,
        transactionIds: [],
        summary: 'potential sanctions match',
        evidence: {},
      });
      break;
    }
  }
}

const alerts = [...engineAlerts, ...muleAlerts, ...sanctionsAlerts];
const ms = Math.round(performance.now() - started);
const r = evaluate(ds, alerts, RULES_IMPLEMENTED);

console.log(`Rules evaluated on ${ds.customers.length} customers / ${ds.transactions.length} transactions in ${ms} ms`);
console.log(`Alerts: ${r.totalAlerts}  ${JSON.stringify(r.alertsByRule)}\n`);
console.log('Scenario                Customer  Expected                                  Fired                                   Result');
for (const s of r.scenarios) {
  const result = s.missed.length ? `MISSED ${s.missed.join(',')}` : s.expectedRules.length === 0 && s.firedRules.length ? 'FALSE POSITIVE' : 'ok';
  const pending = s.pendingModules.length ? ` (pending module: ${s.pendingModules.join(',')})` : '';
  console.log(`${s.scenario.padEnd(23)} ${s.customerId}   ${(s.expectedRules.join(',') || '-').padEnd(41)} ${(s.firedRules.join(',') || '-').padEnd(39)} ${result}${pending}`);
}
console.log(`\nRecall on planted cases: ${r.recall.caught}/${r.recall.expected} = ${(r.recall.value * 100).toFixed(0)}%`);
console.log(`False positives: ${r.falsePositives.alerts} alerts on ${r.falsePositives.customers.length}/${r.falsePositives.benignCustomers} benign customers (${(r.falsePositives.rate * 100).toFixed(1)}%) ${r.falsePositives.customers.join(',')}`);
