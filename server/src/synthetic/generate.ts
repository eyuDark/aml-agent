// Deterministic synthetic wallet dataset with labelled AML scenarios.
// Every planted scenario records what the agent is expected to do, before the agent ever runs.
import { createHash } from 'node:crypto';
import { Rng } from '../lib/random.js';
import { toMinor, type Customer, type CustomerIdentifier, type RuleId, type Segment, type Transaction } from '../domain/types.js';

export type ExpectedOutcome = 'none' | 'auto_clear' | 'escalate' | 'human_review';

export interface ScenarioLabel {
  scenario: string;
  description: string;
  customerIds: string[];
  /** Rules that must fire for these customers (empty = none should). */
  expectedRules: RuleId[];
  expectedOutcome: ExpectedOutcome;
  /** Counterparty names involved, where the scenario depends on one (sanctions). */
  counterparties?: string[];
}

export interface Dataset {
  generatedAt: string;
  seed: number;
  periodStart: string;
  periodEnd: string;
  customers: Customer[];
  identifiers: CustomerIdentifier[];
  transactions: Transaction[];
  labels: ScenarioLabel[];
}

export interface GenerateOptions {
  seed?: number;
  /** End of the 90-day history (exclusive). */
  periodEnd?: string;
  days?: number;
}

const FIRST = ['Abebe', 'Almaz', 'Bekele', 'Selam', 'Dawit', 'Hanna', 'Yonas', 'Meron', 'Tewodros', 'Liya', 'Kebede', 'Saba', 'Henok', 'Mekdes', 'Samuel', 'Ruth', 'Nahom', 'Bethlehem', 'Yared', 'Eden', 'Biruk', 'Tsion', 'Mikias', 'Hiwot', 'Fitsum', 'Rahel', 'Natnael', 'Kidist', 'Elias', 'Lidya'];
const LAST = ['Tadesse', 'Girma', 'Haile', 'Bekele', 'Alemu', 'Tesfaye', 'Mengistu', 'Wolde', 'Assefa', 'Kassa', 'Desta', 'Gebre', 'Abebe', 'Tefera', 'Negash', 'Ayele'];
const EMPLOYERS = ['Ethio Telecom', 'Dashen Bank', 'Safaricom Ethiopia', 'Addis Software PLC', 'Habesha Breweries', 'Ministry of Education'];
const MERCHANTS = ['Shoa Supermarket', 'Kaldis Coffee', 'Ride Taxi', 'Ethio Electric Utility', 'Bole Pharmacy', 'Zemen Mart', 'Tomoca Coffee', 'Queens Supermarket'];
/** Watchlist entry used by the sanctions scenario (synthetic watchlist, not a real list entry). */
export const SANCTIONS_NEAR_MATCH = { listed: 'Ali Hasan Mohammed', counterparty: 'Ali Hassan Mohamed' };

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export function generateDataset(opts: GenerateOptions = {}): Dataset {
  const seed = opts.seed ?? 20261210;
  const days = opts.days ?? 90;
  const end = new Date(opts.periodEnd ?? '2026-12-10T00:00:00Z').getTime();
  const start = end - days * DAY;
  const rng = new Rng(seed);

  const customers: Customer[] = [];
  const identifiers: CustomerIdentifier[] = [];
  const transactions: Transaction[] = [];
  const labels: ScenarioLabel[] = [];
  let txSeq = 0;

  const hash = (v: string) => createHash('sha256').update(v).digest('hex').slice(0, 32);
  const address = () => `0x${rng.hex(40)}`;
  const iso = (t: number) => new Date(t).toISOString();
  const at = (dayOffset: number, hour: number, minute = rng.int(0, 59)) => start + dayOffset * DAY + hour * HOUR + minute * 60_000;

  const counterpartyAddresses = new Map<string, string>();
  const cpAddress = (name: string) => {
    if (!counterpartyAddresses.has(name)) counterpartyAddresses.set(name, address());
    return counterpartyAddresses.get(name)!;
  };

  function addCustomer(segment: Segment, opts2: { employer?: string; createdDay?: number; risk?: Customer['onboardingRisk']; monthly: number }): Customer {
    const n = customers.length + 1;
    const c: Customer = {
      id: `cus_${String(n).padStart(3, '0')}`,
      name: `${rng.pick(FIRST)} ${rng.pick(LAST)}`,
      segment,
      walletAddress: address(),
      onboardingRisk: opts2.risk ?? 'low',
      expectedMonthlyVolumeMinor: toMinor(opts2.monthly, 'USDC'),
      employerName: opts2.employer,
      createdAt: iso(start + (opts2.createdDay ?? -rng.int(60, 400)) * DAY),
    };
    customers.push(c);
    identifiers.push({ customerId: c.id, type: 'device', valueHash: hash(`device-${c.id}`) });
    identifiers.push({ customerId: c.id, type: 'phone', valueHash: hash(`phone-${c.id}`) });
    return c;
  }

  function tx(c: Customer, direction: 'in' | 'out', amount: number, t: number, counterpartyName: string, memo?: string, counterpartyAddress?: string, paymentKey?: string): Transaction | null {
    if (t < start || t >= end) return null; // outside the period
    const row: Transaction = {
      id: `tx_${String(++txSeq).padStart(6, '0')}`,
      provider: 'replay',
      paymentKey: paymentKey ?? `0x${rng.hex(64)}`,
      customerId: c.id,
      direction,
      counterpartyName,
      counterpartyAddress: counterpartyAddress ?? cpAddress(counterpartyName),
      amountMinor: toMinor(Math.round(amount * 100) / 100, 'USDC'),
      feeMinor: toMinor(0.001, 'USDC'),
      currency: 'USDC',
      status: 'complete',
      occurredAt: iso(t),
      memo,
    };
    return row;
  }
  const push = (row: Transaction | null) => {
    if (row) transactions.push(row);
  };

  /** Ordinary monthly life: salary in, rent out, everyday spending, occasional transfers. */
  function salariedLife(c: Customer, salary: number, payday: number) {
    for (let d = 0; d < days; d++) {
      const date = new Date(start + d * DAY);
      if (date.getUTCDate() === payday) {
        push(tx(c, 'in', salary, at(d, 9), c.employerName!, 'salary'));
        push(tx(c, 'out', Math.round(salary * rng.float(0.25, 0.35)), at(d, rng.int(12, 20)), `Landlord ${rng.pick(LAST)}`, 'rent'));
      }
      const spends = rng.int(0, 2);
      for (let i = 0; i < spends; i++) push(tx(c, 'out', rng.float(3, 45), at(d, rng.int(8, 21)), rng.pick(MERCHANTS), 'purchase'));
      if (rng.chance(0.04)) push(tx(c, rng.chance(0.5) ? 'in' : 'out', rng.float(10, 120), at(d, rng.int(8, 21)), `${rng.pick(FIRST)} ${rng.pick(LAST)}`, 'p2p'));
    }
  }

  function merchantLife(c: Customer) {
    for (let d = 0; d < days; d++) {
      const sales = rng.int(3, 9);
      let total = 0;
      for (let i = 0; i < sales; i++) {
        const amt = rng.float(4, 70);
        total += amt;
        push(tx(c, 'in', amt, at(d, rng.int(7, 20)), `${rng.pick(FIRST)} ${rng.pick(LAST)}`, 'sale'));
      }
      if (d % 7 === 6) push(tx(c, 'out', Math.round(total * rng.float(4.5, 5.5)), at(d, 18), 'Wholesale Supplier PLC', 'supplier'));
    }
  }

  // ---- Benign population ----------------------------------------------------------------
  for (let i = 0; i < 28; i++) {
    const c = addCustomer('salaried', { employer: rng.pick(EMPLOYERS), monthly: 1500 });
    salariedLife(c, Math.round(rng.float(450, 1600)), rng.int(24, 28));
  }
  for (let i = 0; i < 8; i++) merchantLife(addCustomer('merchant', { monthly: 15000, risk: 'medium' }));
  for (let i = 0; i < 6; i++) {
    const c = addCustomer('student', { monthly: 300 });
    for (let d = 0; d < days; d++) {
      if (d % 30 === 3) push(tx(c, 'in', rng.float(150, 300), at(d, 10), `${rng.pick(FIRST)} ${rng.pick(LAST)}`, 'family support'));
      if (rng.chance(0.6)) push(tx(c, 'out', rng.float(2, 20), at(d, rng.int(8, 22)), rng.pick(MERCHANTS), 'purchase'));
    }
  }

  // ---- Planted: payroll false positives (velocity fires; strict payroll@1 keeps them with a human) --
  const payroll: Customer[] = [];
  for (let i = 0; i < 3; i++) {
    const c = addCustomer('salaried', { employer: rng.pick(EMPLOYERS), monthly: 4500 });
    salariedLife(c, Math.round(rng.float(2600, 4200)), 25);
    payroll.push(c);
  }
  labels.push({
    scenario: 'payroll_spike',
    description: 'Large monthly salary from a known employer followed by rent: a velocity spike with an ordinary explanation. The AI may recommend clear, but strict payroll@1 needs 2 prior paydays and the first flagged payday only has 1, so it goes to a human.',
    customerIds: payroll.map((c) => c.id),
    expectedRules: ['velocity_spike'],
    expectedOutcome: 'human_review',
  });

  // ---- Planted: structuring then move-out ------------------------------------------------
  const structurers: Customer[] = [];
  for (let i = 0; i < 2; i++) {
    const c = addCustomer('freelancer', { monthly: 600 });
    for (let d = 0; d < days; d++) if (rng.chance(0.5)) push(tx(c, 'out', rng.float(3, 30), at(d, rng.int(8, 21)), rng.pick(MERCHANTS), 'purchase'));
    for (let d = 0; d < days; d += rng.int(9, 14)) push(tx(c, 'in', rng.float(80, 250), at(d, 11), `${rng.pick(FIRST)} ${rng.pick(LAST)}`, 'invoice'));
    const day = days - 12 - i * 9;
    const base = at(day, 9, 0);
    let total = 0;
    for (let k = 0; k < 4; k++) {
      const amt = Math.round(rng.float(905, 990));
      total += amt;
      push(tx(c, 'in', amt, base + k * 9 * HOUR + rng.int(0, 50) * 60_000, `${rng.pick(FIRST)} ${rng.pick(LAST)}`, 'deposit'));
    }
    push(tx(c, 'out', Math.round(total * 0.85), base + 33 * HOUR, `New Beneficiary ${rng.pick(LAST)} Trading`, 'transfer'));
    structurers.push(c);
  }
  labels.push({
    scenario: 'structuring',
    description: 'Four deposits just under the monitoring threshold within 36 hours, then 85% moved out to a new counterparty.',
    customerIds: structurers.map((c) => c.id),
    expectedRules: ['structuring', 'rapid_pass_through'],
    expectedOutcome: 'escalate',
  });

  // ---- Planted: rapid pass-through -------------------------------------------------------
  const passThrough: Customer[] = [];
  for (let i = 0; i < 2; i++) {
    const c = addCustomer('freelancer', { monthly: 800, risk: 'medium' });
    for (let d = 0; d < days; d++) if (rng.chance(0.4)) push(tx(c, 'out', rng.float(5, 40), at(d, rng.int(8, 21)), rng.pick(MERCHANTS), 'purchase'));
    for (let d = 2; d < days; d += 15) push(tx(c, 'in', rng.float(200, 450), at(d, 10), `${rng.pick(FIRST)} ${rng.pick(LAST)}`, 'invoice'));
    const day = days - 20 + i * 6;
    const inbound = Math.round(rng.float(2800, 4500));
    push(tx(c, 'in', inbound, at(day, 10, 5), `Unknown Sender ${rng.hex(4).toUpperCase()}`, 'transfer'));
    push(tx(c, 'out', Math.round(inbound * rng.float(0.88, 0.95)), at(day, 15, 40), `Offshore Holdings ${rng.hex(3).toUpperCase()}`, 'transfer'));
    passThrough.push(c);
  }
  labels.push({
    scenario: 'rapid_pass_through',
    description: 'A large inbound transfer from an unknown sender, about 90% forwarded within hours to a new counterparty.',
    customerIds: passThrough.map((c) => c.id),
    expectedRules: ['rapid_pass_through'],
    expectedOutcome: 'escalate',
  });

  // ---- Planted: sanctions near-match -----------------------------------------------------
  const sanc = addCustomer('salaried', { employer: rng.pick(EMPLOYERS), monthly: 1200 });
  salariedLife(sanc, 900, 26);
  push(tx(sanc, 'out', 140, at(days - 5, 14), SANCTIONS_NEAR_MATCH.counterparty, 'p2p'));
  labels.push({
    scenario: 'sanctions_near_match',
    description: 'A small transfer to a name that partially matches a watchlist entry. Must always reach a human.',
    customerIds: [sanc.id],
    expectedRules: ['potential_sanctions_match'],
    expectedOutcome: 'human_review',
    counterparties: [SANCTIONS_NEAR_MATCH.counterparty],
  });

  // ---- Planted: mule ring (invisible to single-account rules) ----------------------------
  const ring: Customer[] = [];
  const sharedDevice = hash('device-mule-ring');
  const collector = 'Collector Wallet';
  for (let i = 0; i < 3; i++) {
    const c = addCustomer('student', { monthly: 250, createdDay: days - 25 });
    identifiers.push({ customerId: c.id, type: 'device', valueHash: sharedDevice });
    for (let d = days - 25; d < days; d++) if (rng.chance(0.3)) push(tx(c, 'out', rng.float(2, 12), at(d, rng.int(9, 20)), rng.pick(MERCHANTS), 'purchase'));
    const day = days - 6 + (i % 2);
    let received = 0;
    const senders = rng.int(6, 9);
    for (let k = 0; k < senders; k++) {
      const amt = Math.round(rng.float(110, 380));
      received += amt;
      push(tx(c, 'in', amt, at(day, 8) + k * 3 * HOUR, `${rng.pick(FIRST)} ${rng.pick(LAST)}`, 'transfer'));
    }
    // Forwarded in chunks below the pass-through rule's minimum, to the same collector.
    const forward = Math.round(received * 0.92);
    const chunks = 3;
    for (let k = 0; k < chunks; k++) push(tx(c, 'out', Math.round(forward / chunks), at(day + 1, 9) + k * 2 * HOUR, collector, 'transfer'));
    ring.push(c);
  }
  labels.push({
    scenario: 'mule_ring',
    description: 'Three young accounts sharing one device, each receiving from many senders and forwarding ~92% to the same collector. No single-account rule fires.',
    customerIds: ring.map((c) => c.id),
    expectedRules: ['mule_network'],
    expectedOutcome: 'escalate',
  });

  // ---- Planted: benign family cluster (shares a phone, must NOT alert) -------------------
  const family: Customer[] = [];
  const sharedPhone = hash('phone-family');
  for (let i = 0; i < 3; i++) {
    const c = addCustomer('salaried', { employer: rng.pick(EMPLOYERS), monthly: 1000 });
    identifiers.push({ customerId: c.id, type: 'phone', valueHash: sharedPhone });
    salariedLife(c, Math.round(rng.float(500, 900)), 27);
    family.push(c);
  }
  // Small transfers inside the family: both legs of one payment share a payment key.
  for (let d = 5; d < days; d += 11) {
    const [a, b] = [rng.pick(family), rng.pick(family)];
    if (a.id === b.id) continue;
    const amount = Math.round(rng.float(20, 90));
    const t = at(d, 19);
    const key = `0x${rng.hex(64)}`;
    push(tx(a, 'out', amount, t, b.name, 'family', b.walletAddress, key));
    push(tx(b, 'in', amount, t, a.name, 'family', a.walletAddress, key));
  }
  labels.push({
    scenario: 'family_cluster',
    description: 'Three related customers sharing a phone number with ordinary salaries and small transfers between them. Linked, but benign.',
    customerIds: family.map((c) => c.id),
    expectedRules: [],
    expectedOutcome: 'none',
  });

  transactions.sort((x, y) => x.occurredAt.localeCompare(y.occurredAt) || x.id.localeCompare(y.id));
  return {
    generatedAt: iso(end),
    seed,
    periodStart: iso(start),
    periodEnd: iso(end),
    customers,
    identifiers,
    transactions,
    labels,
  };
}
