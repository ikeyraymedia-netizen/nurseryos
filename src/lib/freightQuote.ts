import { getTruckWeightCapacity } from './capacity';
export function cityState(address: string): string {
  const lines = String(address || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const withoutZip = lines[i].replace(/\s+\d{5}(?:-\d{4})?$/, '').trim();
    if (/,\s*[A-Za-z]{2}$/.test(withoutZip)) return withoutZip;
  }
  return lines[lines.length - 1] || '';
}

/** Pickup city when the nursery has not saved its own ship-from address yet. */
export function pickupCity(nurseryName: string, shippingAddress: string): string {
  const saved = cityState(shippingAddress);
  if (saved) return saved;
  if (nurseryName.toLowerCase().includes('bayou')) return 'Forest Hill, LA';
  return 'Pickup address not on file';
}

export interface FreightQuoteStop {
  customer: string;
  city: string;
  address: string;
  weightLbs: number;
}

export interface FreightQuoteReply {
  id: string;
  carrierName: string;
  amount: number;
  pickupWindow: string;
  pickupDate: string;
  pickupTime: string;
  deliveryDate: string;
  deliveryTime: string;
  note: string;
  submittedAt: string;
  bookedAt: string;
  etaDate: string;
  etaTime: string;
}

/** What a carrier is allowed to see. Plant prices never belong here. */
export interface FreightQuoteView {
  truckName: string;
  truckType: string;
  loadingDate: string;
  nurseryName: string;
  pickup: string;
  pickups: string[];
  stops: FreightQuoteStop[];
  totalWeightLbs: number;
  quotes: FreightQuoteReply[];
  chosenQuoteId: string | null;
}

export const FREIGHT_COMMODITIES = [
  'Floor Loaded Plants',
  'Racked Plants',
  'Floor Loaded/Racked Plants',
  'Trees'
] as const;

export type FreightCommodity = (typeof FREIGHT_COMMODITIES)[number];

export function freightCommodity(value: unknown): FreightCommodity {
  const text = String(value || '').trim().toLowerCase();
  const match = FREIGHT_COMMODITIES.find((option) => option.toLowerCase() === text);
  return match || 'Floor Loaded Plants';
}

/** A tree tarp is only relevant when the load is trees, and only when the nursery checked it. */
export function needsTreeTarp(commodity: unknown, checked: unknown): boolean {
  if (freightCommodity(commodity) !== 'Trees') return false;
  return checked === true || checked === 1 || checked === 'true' || checked === 'on' || checked === '1';
}

/** Addresses the nursery chose to show the carrier. Blank and duplicate rows are dropped. */
export function cleanPickupAddresses(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const addresses: string[] = [];
  for (const row of value) {
    const address = String(row || '')
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .join('\n')
      .slice(0, 240);
    const key = address.toLowerCase().replace(/\s+/g, ' ');
    if (!address || seen.has(key)) continue;
    seen.add(key);
    addresses.push(address);
    if (addresses.length >= 8) break;
  }
  return addresses;
}

export function sameAddress(a: string, b: string): boolean {
  return a.trim().toLowerCase().replace(/\s+/g, ' ') === b.trim().toLowerCase().replace(/\s+/g, ' ');
}

/** BOL address wins. The customer ship-to is only used when the BOL has not saved one. */
export function dropDeliveryAddress(bolAddress?: string, customerAddress?: string): string {
  const bol = String(bolAddress || '').trim();
  if (bol) return bol;
  return String(customerAddress || '').trim();
}

export function freightStop(input: {
  customerName?: string;
  shippingAddress?: string;
  weightLbs?: number;
}): FreightQuoteStop {
  const address = String(input.shippingAddress || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n')
    .slice(0, 400);
  return {
    customer: String(input.customerName || 'Delivery').trim() || 'Delivery',
    city: cityState(address) || 'City not on file',
    address,
    weightLbs: Math.max(0, Math.round(Number(input.weightLbs) || 0))
  };
}

export function formatQuoteDay(isoDate: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return isoDate;
  return new Date(`${isoDate}T00:00:00`).toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric'
  });
}

export function formatQuoteTime(hhmm: string): string {
  const match = /^(\d{2}):(\d{2})$/.exec(hhmm);
  if (!match) return hhmm;
  const hour = Number(match[1]);
  const suffix = hour >= 12 ? 'PM' : 'AM';
  return `${hour % 12 || 12}:${match[2]} ${suffix}`;
}

export function isQuoteDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value);
}

export function isQuoteTime(value: string): boolean {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}
export function quoteWeightLabel(truckType: string): string {
  const capacity = getTruckWeightCapacity(truckType);
  if (capacity === 10000) return '10k lbs or less';
  if (capacity === 45000) return '45,000 or less';
  if (capacity > 0) return `${capacity.toLocaleString('en-US')} lbs or less`;
  return '';
}

export function totalStopWeight(stops: FreightQuoteStop[]): number {
  return stops.reduce((sum, stop) => sum + stop.weightLbs, 0);
}

export interface FreightCarrierContact {
  name: string;
  email: string;
}

function carrierEmailOk(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

/** Blank rows are skipped. A row with a name or a bad email is rejected. */
export function freightCarrierDrafts(
  value: unknown
): { carriers: FreightCarrierContact[] } | { error: string } {
  if (!Array.isArray(value)) return { carriers: [] };
  const seen = new Set<string>();
  const carriers: FreightCarrierContact[] = [];
  for (const row of value) {
    const record = row && typeof row === 'object' ? (row as Record<string, unknown>) : {};
    const name = String(record.name || '').trim().slice(0, 80);
    const email = String(record.email || '').trim().toLowerCase();
    if (!name && !email) continue;
    if (!carrierEmailOk(email)) return { error: 'Enter a valid email for each carrier or broker.' };
    if (seen.has(email)) continue;
    seen.add(email);
    carriers.push({ name, email });
    if (carriers.length >= 20) break;
  }
  return { carriers };
}

export function freightRequestEmail(input: {
  nurseryName: string;
  truckName: string;
  loadingDate: string;
  url: string;
}): { subject: string; text: string } {
  const when = isQuoteDate(input.loadingDate) ? formatQuoteDay(input.loadingDate) : '';
  const subject = `Freight quote — ${input.truckName}`;
  const text = [
    `${input.nurseryName} needs a rate for this truck.`,
    when ? `Pickup is ${when}.` : '',
    'Open this link and enter your rate:',
    input.url
  ]
    .filter(Boolean)
    .join('\n\n');
  return { subject, text };
}

export function freightAcceptanceEmail(input: {
  nurseryName: string;
  truckName: string;
  loadingDate: string;
  carrierName: string;
  amount: number;
  url: string;
}): { subject: string; text: string } {
  const when = isQuoteDate(input.loadingDate) ? formatQuoteDay(input.loadingDate) : '';
  const rate = input.amount.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
  const subject = `We need this truck — ${input.truckName}`;
  const text = [
    `${input.nurseryName} accepted the rate from ${input.carrierName} for ${rate}.`,
    when ? `Pickup is ${when}.` : '',
    'Open this link to confirm the truck is booked and enter the pickup time:',
    input.url
  ]
    .filter(Boolean)
    .join('\n\n');
  return { subject, text };
}
