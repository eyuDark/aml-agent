// Runs the rules over the labelled synthetic dataset and prints recall and false positives.
import { generateDataset } from '../src/synthetic/generate.js';
import { evaluateAll } from '../src/rules/engine.js';
import { evaluate } from '../src/rules/evaluation.js';

const ds = generateDataset();
const started = performance.now();
const alerts = evaluateAll(ds.customers, ds.transactions);
const ms = Math.round(performance.now() - started);
const r = evaluate(ds, alerts);

console.log(`Rules evaluated on ${ds.customers.length} customers / ${ds.transactions.length} transactions in ${ms} ms`);
console.log(`Alerts: ${r.totalAlerts}  ${JSON.stringify(r.alertsByRule)}\n`);
console.log('Scenario                Customer  Expected                                  Fired                                   Result');
for (const s of r.scenarios) {
  const result = s.missed.length ? `MISSED ${s.missed.join(',')}` : s.expectedRules.length === 0 && s.firedRules.length ? 'FALSE POSITIVE' : 'ok';
  const pending = s.pendingModules.length ? ` (pending module: ${s.pendingModules.join(',')})` : '';
  console.log(`${s.scenario.padEnd(23)} ${s.customerId}   ${(s.expectedRules.join(',') || '-').padEnd(41)} ${(s.firedRules.join(',') || '-').padEnd(39)} ${result}${pending}`);
}
console.log(`\nRecall on planted cases (rules in engine): ${r.recall.caught}/${r.recall.expected} = ${(r.recall.value * 100).toFixed(0)}%`);
console.log(`False positives: ${r.falsePositives.alerts} alerts on ${r.falsePositives.customers.length}/${r.falsePositives.benignCustomers} benign customers (${(r.falsePositives.rate * 100).toFixed(1)}%) ${r.falsePositives.customers.join(',')}`);
