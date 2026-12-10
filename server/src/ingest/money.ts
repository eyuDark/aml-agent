// Money = integer minor units. Provider amounts arrive as decimal strings; parse them with string
// arithmetic only (never parseFloat * 10^n — that silently loses precision on amounts like
// "0.001052425").

/** Plain non-negative decimal: optional fractional part, no sign, no exponent. */
const DECIMAL_RE = /^(0|[1-9]\d*)(\.(\d+))?$/;

/**
 * Parses a decimal string into an integer number of minor units with `decimals` precision.
 * Throws on anything that is not a plain non-negative decimal, has more than `decimals` fractional
 * digits, or whose minor-unit value is not a safe integer.
 */
export function parseDecimalMinor(s: string, decimals: number): number {
  const m = DECIMAL_RE.exec(s);
  if (!m) throw new Error(`not a plain non-negative decimal: ${JSON.stringify(s)}`);
  const [, intPart = '0', , fracPart = ''] = m;
  if (fracPart.length > decimals) {
    throw new Error(`more than ${decimals} decimal places: ${JSON.stringify(s)}`);
  }
  const minor = BigInt(intPart) * 10n ** BigInt(decimals) + BigInt(fracPart.padEnd(decimals, '0') || '0');
  const n = Number(minor);
  if (!Number.isSafeInteger(n)) throw new Error(`amount out of safe integer range: ${JSON.stringify(s)}`);
  return n;
}
