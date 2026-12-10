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
  const span = `${hours}h ${minutes}m`;
  return { text: overdue ? `Overdue by ${span}` : `${span} left`, overdue };
}

export function humanize(s: string): string {
  return s.replace(/_/g, ' ');
}

export function formatDateTime(iso: string): string {
  return new Date(iso).toLocaleString();
}
