// Writes the labelled synthetic dataset to data/generated/.
import { mkdir, writeFile } from 'node:fs/promises';
import { generateDataset } from '../src/synthetic/generate.js';

const ds = generateDataset();
await mkdir('data/generated', { recursive: true });
await writeFile('data/generated/dataset.json', JSON.stringify(ds, null, 2));
await writeFile('data/generated/labels.json', JSON.stringify(ds.labels, null, 2));
console.log(`customers=${ds.customers.length} transactions=${ds.transactions.length} scenarios=${ds.labels.length}`);
console.log(`period ${ds.periodStart} -> ${ds.periodEnd}`);
for (const l of ds.labels) console.log(`  ${l.scenario.padEnd(22)} ${l.customerIds.join(',')}  expect=${l.expectedOutcome}`);
