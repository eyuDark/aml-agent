import { describe, expect, it } from 'vitest';
import { jaroWinkler, nameScore, normalizeName } from '../src/screening/match.js';
import { POTENTIAL_MATCH_THRESHOLD } from '../src/screening/provider.js';
import { SyntheticWatchlistProvider } from '../src/screening/synthetic.js';
import { generateDataset } from '../src/synthetic/generate.js';

describe('jaroWinkler', () => {
  it('matches known reference values', () => {
    expect(jaroWinkler('MARTHA', 'MARHTA')).toBeCloseTo(0.961, 3);
    expect(jaroWinkler('DWAYNE', 'DUANE')).toBeCloseTo(0.84, 2);
    expect(jaroWinkler('DIXON', 'DICKSONX')).toBeCloseTo(0.813, 3);
  });
  it('identical strings score 1', () => {
    expect(jaroWinkler('same', 'same')).toBe(1);
    expect(jaroWinkler('', '')).toBe(1);
  });
  it('handles empty strings', () => {
    expect(jaroWinkler('', 'abc')).toBe(0);
    expect(jaroWinkler('abc', '')).toBe(0);
  });
});

describe('normalizeName', () => {
  it('strips diacritics, case, and punctuation, and collapses whitespace', () => {
    expect(normalizeName('Ángel   Muñoz-Pérez.')).toBe('angel munoz perez');
  });
  it('drops common honorifics/particles', () => {
    expect(normalizeName('Dr. Rashid Al-Jabari')).toBe('rashid jabari');
  });
});

describe('nameScore', () => {
  it('is token-order invariant', () => {
    expect(nameScore('Mohammed Ali Hasan', 'Ali Hasan Mohammed')).toBeGreaterThanOrEqual(0.85);
  });
  it('still catches real transliteration variants', () => {
    expect(nameScore('Ali Hassan Mohamed', 'Ali Hasan Mohammed')).toBeGreaterThanOrEqual(0.85);
  });
  it('scores a clearly different name low', () => {
    expect(nameScore('John Smith', 'Ali Hasan Mohammed')).toBeLessThan(0.85);
  });
});

describe('SyntheticWatchlistProvider false-positive guard', () => {
  it('flags exactly one counterparty name across the full synthetic dataset', async () => {
    const dataset = generateDataset();
    const customerNames = new Set(dataset.customers.map((c) => c.name));
    const outboundNames = new Set<string>();
    for (const tx of dataset.transactions) {
      if (tx.direction !== 'out') continue;
      if (/^0x/i.test(tx.counterpartyName)) continue; // wallet address, not a name
      if (customerNames.has(tx.counterpartyName)) continue; // one of our own customers (e.g. family transfers)
      outboundNames.add(tx.counterpartyName);
    }
    expect(outboundNames.size).toBeGreaterThan(50); // sanity: scan actually covers the dataset

    const provider = new SyntheticWatchlistProvider();
    const scored: { name: string; score: number }[] = [];
    for (const name of outboundNames) {
      const [person, org] = await Promise.all([provider.screen(name, 'person'), provider.screen(name, 'organization')]);
      scored.push({ name, score: Math.max(person.bestScore, org.bestScore) });
    }

    const matches = scored.filter((s) => s.score >= POTENTIAL_MATCH_THRESHOLD);
    expect(matches.map((m) => m.name)).toEqual(['Ali Hassan Mohamed']);
    expect(matches[0]!.score).toBeGreaterThanOrEqual(0.85);
  });
});
