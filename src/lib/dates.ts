/** Local calendar helpers (YYYY-MM-DD). */

export function toDateKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** Parse YYYY-MM-DD as a local calendar date (avoids UTC off-by-one). */
export function parseDateKey(dateKey: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateKey || '').trim());
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const dt = new Date(y, m - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) return null;
  return dt;
}

/**
 * Compute a due date from invoice/bill date + payment terms text.
 * Supports Net/NET 10–90, Due on Receipt, COD, and loose variants like "30 days".
 * Returns null if terms are unknown.
 */
export function dueDateFromPaymentTerms(
  billDateKey: string,
  paymentTerms?: string | null
): string | null {
  const base = parseDateKey(billDateKey);
  if (!base) return null;

  const raw = String(paymentTerms || '').trim();
  if (!raw) return null;

  const normalized = raw.toLowerCase().replace(/[_/]+/g, ' ').replace(/\s+/g, ' ').trim();

  if (
    normalized === 'due on receipt' ||
    normalized === 'upon receipt' ||
    normalized === 'cod' ||
    normalized === 'cod (pickup)' ||
    normalized === 'pre-pay' ||
    normalized === 'prepay' ||
    normalized === 'pre pay' ||
    normalized.includes('due on receipt') ||
    normalized.includes('upon receipt') ||
    normalized === 'cash' ||
    normalized === 'cash on delivery'
  ) {
    return billDateKey;
  }

  const netMatch =
    normalized.match(/\bnet\s*[-:]?\s*(\d{1,3})\b/) ||
    normalized.match(/\b(\d{1,3})\s*(?:day|days|net)\b/);
  if (netMatch) {
    const days = Number(netMatch[1]);
    if (!Number.isFinite(days) || days < 0 || days > 365) return null;
    base.setDate(base.getDate() + days);
    return toDateKey(base);
  }

  // Bare number only (e.g. "30")
  if (/^\d{1,3}$/.test(normalized)) {
    const days = Number(normalized);
    if (days > 0 && days <= 365) {
      base.setDate(base.getDate() + days);
      return toDateKey(base);
    }
  }

  return null;
}

/** Invoice terms menu. The first choice must not be a fallback for an unmatched value. */
export const INVOICE_PAYMENT_TERM_OPTIONS = [
  'Due on Receipt',
  'COD',
  'Net 15',
  'Net 30',
  'Net 45',
  'Net 60'
] as const;

/**
 * Map stored terms onto the invoice menu.
 * "NET 30" is not the same string as "Net 30", and a select with no matching
 * option shows the first choice (Due on Receipt) while the due date stays Net 30.
 */
export function canonicalPaymentTerms(raw?: string | null): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  const normalized = trimmed.toLowerCase().replace(/[_/]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (
    normalized === 'due on receipt' ||
    normalized === 'upon receipt' ||
    normalized === 'due upon receipt' ||
    normalized.includes('due on receipt') ||
    normalized.includes('upon receipt')
  ) {
    return 'Due on Receipt';
  }
  if (
    normalized === 'cod' ||
    normalized === 'cod (pickup)' ||
    normalized === 'cash' ||
    normalized === 'cash on delivery'
  ) {
    return 'COD';
  }
  if (normalized === 'pre-pay' || normalized === 'prepay' || normalized === 'pre pay') {
    return 'Pre-Pay';
  }
  const net = normalized.match(/^net\s*[-:]?\s*(\d{1,3})$/);
  if (net) return `Net ${net[1]}`;
  return trimmed;
}

/** Menu choices, plus the current term when it is not one of the presets. */
export function invoicePaymentTermOptions(current?: string | null): string[] {
  const term = canonicalPaymentTerms(current);
  const options: string[] = [...INVOICE_PAYMENT_TERM_OPTIONS];
  if (term && !options.includes(term)) options.push(term);
  return options;
}

/** Print a YYYY-MM-DD on that calendar day. `new Date('YYYY-MM-DD')` is UTC and shows the day before in the US. */
export function formatDateKey(dateKey: string, style: 'long' | 'short' = 'long'): string {
  const date = parseDateKey(String(dateKey || '').slice(0, 10));
  if (!date) return '';
  return date.toLocaleDateString(undefined, style === 'long' ? { dateStyle: 'long' } : undefined);
}

/** Sunday (local) as YYYY-MM-DD for the week containing `date`. */
export function startOfWeekSunday(date = new Date()): string {
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  d.setDate(d.getDate() - d.getDay()); // back to Sunday
  return toDateKey(d);
}

export function addDaysToDateKey(dateKey: string, days: number): string {
  const [y, m, d] = dateKey.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  dt.setDate(dt.getDate() + days);
  return toDateKey(dt);
}

export function weekDateKeysFromSunday(weekStartSunday: string): string[] {
  return Array.from({ length: 7 }, (_, i) => addDaysToDateKey(weekStartSunday, i));
}

export function formatDayChipLabel(dateKey: string): { weekday: string; monthDay: string } {
  const [y, m, d] = dateKey.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  return {
    weekday: date.toLocaleDateString(undefined, { weekday: 'short' }),
    monthDay: date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
  };
}
