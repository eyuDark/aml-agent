// Deterministic AML rules. Each rule is a pure function of (customer, transactions, config):
// no I/O, no clock. Given the same history they always return the same alerts, which is what
// makes streaming, batch replay and backtesting agree.
import { formatMoney, type AlertCandidate, type Customer, type Severity, type Transaction } from '../domain/types.js';
import type { PassThroughConfig, StructuringConfig, VelocityConfig } from './config.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ms = (t: Transaction) => Date.parse(t.occurredAt);
const settled = (txs: Transaction[]) => txs.filter((t) => t.status === 'complete').sort((a, b) => ms(a) - ms(b) || a.id.localeCompare(b.id));
const pct = (num: number, den: number) => Math.round((num / den) * 1000) / 10;

/** Several deposits just under the monitoring threshold inside a short window. */
export function structuring(customer: Customer, history: Transaction[], cfg: StructuringConfig, version: number): AlertCandidate[] {
  const floor = cfg.thresholdMinor * (1 - cfg.bandPct / 100);
  const deposits = settled(history).filter((t) => t.direction === 'in' && t.amountMinor >= floor && t.amountMinor < cfg.thresholdMinor);
  const out: AlertCandidate[] = [];
  let i = 0;
  while (i < deposits.length) {
    const anchor = deposits[i]!;
    const windowEnd = ms(anchor) + cfg.windowHours * HOUR;
    const cluster = deposits.slice(i).filter((d) => ms(d) <= windowEnd);
    if (cluster.length >= cfg.minCount) {
      const total = cluster.reduce((s, d) => s + d.amountMinor, 0);
      const spanHours = Math.round((ms(cluster[cluster.length - 1]!) - ms(anchor)) / HOUR);
      out.push({
        ruleId: 'structuring',
        ruleVersion: version,
        customerId: customer.id,
        severity: cluster.length >= cfg.minCount + 1 ? 'high' : 'medium',
        dedupeKey: `structuring:v${version}:${customer.id}:${anchor.id}`,
        transactionIds: cluster.map((d) => d.id),
        summary: `${cluster.length} deposits just under ${formatMoney(cfg.thresholdMinor, anchor.currency)} within ${spanHours}h (total ${formatMoney(total, anchor.currency)})`,
        evidence: {
          depositCount: cluster.length,
          totalMinor: total,
          spanHours,
          thresholdMinor: cfg.thresholdMinor,
          bandFloorMinor: Math.round(floor),
        },
      });
      i += cluster.length; // a deposit belongs to at most one structuring alert
    } else {
      i += 1;
    }
  }
  return out;
}

/** 24h volume far above the customer's own recent daily average. */
export function velocitySpike(customer: Customer, history: Transaction[], cfg: VelocityConfig, version: number): AlertCandidate[] {
  const txs = settled(history);
  if (txs.length === 0) return [];
  const firstSeen = ms(txs[0]!);
  const windowMs = cfg.windowHours * HOUR;
  const out: AlertCandidate[] = [];
  let quietUntil = -Infinity;

  for (let i = 0; i < txs.length; i++) {
    const now = ms(txs[i]!);
    if (now < quietUntil) continue; // one alert per spike
    if (now - firstSeen < cfg.minHistoryDays * DAY) continue;

    const windowStart = now - windowMs;
    const window = txs.filter((t) => ms(t) > windowStart && ms(t) <= now);
    const volume = window.reduce((s, t) => s + t.amountMinor, 0);
    const baseStart = windowStart - cfg.baselineDays * DAY;
    const baseline = txs.filter((t) => ms(t) >= baseStart && ms(t) <= windowStart).reduce((s, t) => s + t.amountMinor, 0) / cfg.baselineDays;
    const ratio = baseline > 0 ? volume / baseline : Infinity;

    if (volume >= cfg.minVolumeMinor && volume > cfg.multiplier * baseline) {
      const cur = txs[i]!.currency;
      const severity: Severity = ratio >= cfg.multiplier * 4 ? 'high' : ratio >= cfg.multiplier * 2 ? 'medium' : 'low';
      out.push({
        ruleId: 'velocity_spike',
        ruleVersion: version,
        customerId: customer.id,
        severity,
        dedupeKey: `velocity_spike:v${version}:${customer.id}:${txs[i]!.id}`,
        transactionIds: window.map((t) => t.id),
        summary: `24h volume ${formatMoney(volume, cur)} is ${Number.isFinite(ratio) ? Math.round(ratio * 10) / 10 : '∞'}x the ${cfg.baselineDays}-day daily average (${formatMoney(Math.round(baseline), cur)})`,
        evidence: {
          volumeMinor: volume,
          baselineDailyMinor: Math.round(baseline),
          ratio: Number.isFinite(ratio) ? Math.round(ratio * 10) / 10 : -1,
          multiplier: cfg.multiplier,
          inboundMinor: window.filter((t) => t.direction === 'in').reduce((s, t) => s + t.amountMinor, 0),
          outboundMinor: window.filter((t) => t.direction === 'out').reduce((s, t) => s + t.amountMinor, 0),
        },
      });
      quietUntil = now + windowMs;
    }
  }
  return out;
}

/** A large inbound amount mostly forwarded out again within hours. */
export function rapidPassThrough(customer: Customer, history: Transaction[], cfg: PassThroughConfig, version: number): AlertCandidate[] {
  const txs = settled(history);
  const windowMs = cfg.windowHours * HOUR;
  const consumed = new Set<string>();
  const out: AlertCandidate[] = [];

  for (const inbound of txs) {
    if (inbound.direction !== 'in' || inbound.amountMinor < cfg.minInboundMinor) continue;
    const t0 = ms(inbound);
    const outflows = txs.filter((t) => t.direction === 'out' && ms(t) > t0 && ms(t) <= t0 + windowMs);
    if (outflows.length === 0 || outflows.some((o) => consumed.has(o.id))) continue;
    const outTotal = outflows.reduce((s, t) => s + t.amountMinor, 0);
    const ratio = pct(outTotal, inbound.amountMinor);
    if (ratio < cfg.outflowPct) continue;

    outflows.forEach((o) => consumed.add(o.id));
    const hoursToFirst = Math.round(((ms(outflows[0]!) - t0) / HOUR) * 10) / 10;
    const largest = outflows.reduce((a, b) => (b.amountMinor > a.amountMinor ? b : a));
    out.push({
      ruleId: 'rapid_pass_through',
      ruleVersion: version,
      customerId: customer.id,
      severity: inbound.amountMinor >= cfg.minInboundMinor * 4 ? 'high' : 'medium',
      dedupeKey: `rapid_pass_through:v${version}:${customer.id}:${inbound.id}`,
      transactionIds: [inbound.id, ...outflows.map((o) => o.id)],
      summary: `${ratio}% of a ${formatMoney(inbound.amountMinor, inbound.currency)} inbound left within ${cfg.windowHours}h (first outflow after ${hoursToFirst}h, mostly to ${largest.counterpartyName})`,
      evidence: {
        inboundMinor: inbound.amountMinor,
        outflowMinor: outTotal,
        outflowPct: ratio,
        hoursToFirstOutflow: hoursToFirst,
        outflowCount: outflows.length,
        mainBeneficiary: largest.counterpartyName,
      },
    });
  }
  return out;
}
