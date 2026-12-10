// Small, pure display-formatting helpers shared by the page components.

export function formatMoney(amountMinor: number, currency: string): string {
  const decimals = currency === 'USDC' ? 6 : 2; // USDC = 6 decimals, ETB and others = 2
  const value = amountMinor / 10 ** decimals;
  const formatted = new Intl.NumberFormat('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: decimals,
  }).format(value);
  return `${formatted} ${currency}`;
}

export function formatSla(slaDueAt: string): { text: string; overdue: boolean } {
  const diffMs = new Date(slaDueAt).getTime() - Date.now();
  const overdue = diffMs < 0;
  const totalMinutes = Math.floor(Math.abs(diffMs) / 60000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (overdue) {
    return { text: `Overdue ${hours > 0 ? `${hours}h` : `${minutes}m`}`, overdue };
  }
  return { text: `${hours}h ${minutes}m left`, overdue };
}

export function humanize(s: string): string {
  return s.replace(/_/g, ' ');
}

export function formatDateTime(iso: string): string {
  return new Date(iso).toLocaleString();
}

/** Relative time ("3h ago" / "in 2h") with the exact local time as a title-attribute string. */
export function formatRelative(iso: string): { text: string; title: string } {
  const date = new Date(iso);
  const diffMs = Date.now() - date.getTime();
  const future = diffMs < 0;
  const minutes = Math.floor(Math.abs(diffMs) / 60000);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  let span: string;
  if (minutes < 1) span = 'just now';
  else if (minutes < 60) span = `${minutes}m`;
  else if (hours < 24) span = `${hours}h`;
  else span = `${days}d`;
  const text = span === 'just now' ? span : future ? `in ${span}` : `${span} ago`;
  return { text, title: date.toLocaleString() };
}

/** Risk score colour band: green <40, amber 40-69, red >=70, grey for no score. */
export function riskBand(score: number | null): 'low' | 'medium' | 'high' | 'none' {
  if (score === null) return 'none';
  if (score >= 70) return 'high';
  if (score >= 40) return 'medium';
  return 'low';
}

/** Officer-facing names for rule IDs; the ID itself stays internal (code, audit, dedupe keys). */
export const RULES: Record<string, { label: string; description: string }> = {
  structuring: {
    label: 'Split deposits',
    description: 'Several deposits just under the reporting threshold in a short window, as if split to avoid it.',
  },
  velocity_spike: {
    label: 'Volume spike',
    description: "24-hour activity far above this customer's normal daily average.",
  },
  rapid_pass_through: {
    label: 'Money in, straight out',
    description: 'Most of an incoming payment was sent on to others within 24 hours.',
  },
  potential_sanctions_match: {
    label: 'Possible sanctions match',
    description: "A counterparty's name closely matches an entry on a sanctions watchlist.",
  },
  mule_network: {
    label: 'Suspected mule ring',
    description: 'Linked accounts (shared device or phone) that receive from many senders and forward most of it to a few beneficiaries.',
  },
};

export function ruleInfo(ruleId: string): { label: string; description: string } {
  return RULES[ruleId] ?? { label: humanize(ruleId), description: '' };
}
