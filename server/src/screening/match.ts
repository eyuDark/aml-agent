// Pure name-matching primitives for sanctions/PEP screening. No I/O, deterministic.

/**
 * Normalise a name for comparison: Unicode-decompose (NFKD) and strip combining
 * diacritics, lower-case, turn punctuation/hyphens into spaces, collapse whitespace,
 * and drop a small list of common honorifics/particles ("mr", "al", "bin", ...) that
 * carry little identifying signal and otherwise shift token alignment.
 * shortcut: particle list is short and English/Arabic-transliteration-biased; it is
 * not a general multilingual name-parsing solution. Extend PARTICLES if a demo needs more.
 */
const PARTICLES = new Set(['mr', 'mrs', 'ms', 'miss', 'dr', 'sir', 'al', 'el', 'bin', 'ibn', 'bint']);

export function normalizeName(input: string): string {
  const stripped = input
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const tokens = stripped.split(' ').filter((t) => t && !PARTICLES.has(t));
  return tokens.join(' ');
}

function jaro(a: string, b: string): number {
  if (a === b) return 1;
  const la = a.length;
  const lb = b.length;
  if (la === 0 || lb === 0) return 0;
  const matchDistance = Math.max(0, Math.floor(Math.max(la, lb) / 2) - 1);
  const aMatches = new Array<boolean>(la).fill(false);
  const bMatches = new Array<boolean>(lb).fill(false);
  let matches = 0;
  for (let i = 0; i < la; i++) {
    const start = Math.max(0, i - matchDistance);
    const end = Math.min(i + matchDistance + 1, lb);
    for (let j = start; j < end; j++) {
      if (bMatches[j] || a[i] !== b[j]) continue;
      aMatches[i] = true;
      bMatches[j] = true;
      matches++;
      break;
    }
  }
  if (matches === 0) return 0;
  let transpositions = 0;
  let k = 0;
  for (let i = 0; i < la; i++) {
    if (!aMatches[i]) continue;
    while (!bMatches[k]) k++;
    if (a[i] !== b[k]) transpositions++;
    k++;
  }
  return (matches / la + matches / lb + (matches - transpositions / 2) / matches) / 3;
}

/** Standard Jaro-Winkler: prefix scale 0.1, max prefix 4, classic 0.7 boost threshold. */
export function jaroWinkler(a: string, b: string): number {
  const j = jaro(a, b);
  if (j <= 0.7) return j;
  const maxPrefix = 4;
  let prefix = 0;
  while (prefix < maxPrefix && prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  return j + prefix * 0.1 * (1 - j);
}

/** Best one-to-one pairing of tokens (order-insensitive), summed and divided by the longer token count. */
function tokenScore(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const pairs: { i: number; j: number; score: number }[] = [];
  for (let i = 0; i < a.length; i++) {
    for (let j = 0; j < b.length; j++) pairs.push({ i, j, score: jaroWinkler(a[i]!, b[j]!) });
  }
  pairs.sort((x, y) => y.score - x.score || x.i - y.i || x.j - y.j);
  const usedA = new Set<number>();
  const usedB = new Set<number>();
  let total = 0;
  for (const p of pairs) {
    if (usedA.has(p.i) || usedB.has(p.j)) continue;
    usedA.add(p.i);
    usedB.add(p.j);
    total += p.score;
  }
  return total / Math.max(a.length, b.length);
}

/**
 * Overall name similarity, 0..1: the max of a whole-string comparison and a
 * token-based, order-insensitive comparison (so re-ordered name parts still match).
 */
export function nameScore(a: string, b: string): number {
  const na = normalizeName(a);
  const nb = normalizeName(b);
  if (!na || !nb) return 0;
  const whole = jaroWinkler(na, nb);
  const tokens = tokenScore(na.split(' '), nb.split(' '));
  return Math.max(whole, tokens);
}
