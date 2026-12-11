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
  /** Optional time the nursery wants this drop, HH:mm. Empty when they did not set one. */
  time?: string;
  deliveryDate?: string;
  deliveryTime?: string;
  /** Optional receiver cutoff, HH:mm. Empty when the nursery did not set one. */
  cutoffTime?: string;
}

/** The morning after the truck's load date, used as the starting delivery day. */
export function nextQuoteDay(isoDate: string): string {
  if (!isQuoteDate(isoDate)) return '';
  const [year, month, day] = isoDate.split('-').map(Number);
  const date = new Date(year, month - 1, day);
  date.setDate(date.getDate() + 1);
  const monthText = String(date.getMonth() + 1).padStart(2, '0');
  const dayText = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${monthText}-${dayText}`;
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
  email: string;
  phone: string;
  submittedAt: string;
  bookedAt: string;
  etaDate: string;
  etaTime: string;
  rejectedAt: string;
  rejectedReason: string;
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

/** The address a carrier typed with their rate. Blank when it is not a real email. */
export function quoteEmail(value: unknown): string {
  const email = String(value || '').trim().toLowerCase().slice(0, 120);
  return carrierEmailOk(email) ? email : '';
}

/** A 10-digit cell number, shown as (318) 555-0100. Blank when it is too short. */
export function quotePhone(value: unknown): string {
  const digits = String(value || '').replace(/\D/g, '');
  const local = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
  if (local.length !== 10) return '';
  return `(${local.slice(0, 3)}) ${local.slice(3, 6)}-${local.slice(6)}`;
}

export interface SalesRepMember {
  userId: string;
  email?: string;
  displayName?: string;
  role?: string;
  roles?: string[];
}

export interface SalesRepRecipient {
  userId: string;
  email: string;
  name: string;
}

function repLabel(member: SalesRepMember): string {
  const name = String(member.displayName || '').trim();
  if (name) return name;
  const email = String(member.email || '').trim();
  const local = email.split('@')[0]?.trim();
  return local || email || member.userId;
}

function sameRepName(label: string, wanted: string): boolean {
  const left = label.trim().toLowerCase().replace(/\s+/g, ' ');
  const right = wanted.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!left || !right) return false;
  if (left === right) return true;
  const first = left.split(' ')[0] || '';
  return first.length >= 2 && first === right;
}

function isNurseryManager(member: SalesRepMember): boolean {
  const roles = [member.role, ...(member.roles || [])].map((role) => String(role || '').toLowerCase());
  return roles.includes('owner') || roles.includes('admin');
}

/**
 * Sales reps credited on the truck. A short name like "Ikey" matches "Ikey Ray".
 * When the truck has no matching rep, the nursery owner and admins are alerted instead.
 */
export function salesRepsForTruck(members: SalesRepMember[], names: string[]): SalesRepRecipient[] {
  const wanted = names.map((name) => String(name || '').trim()).filter(Boolean);
  const named = wanted.length
    ? members.filter((member) => wanted.some((name) => sameRepName(repLabel(member), name)))
    : [];
  const chosen = named.length ? named : members.filter(isNurseryManager);
  const seen = new Set<string>();
  const recipients: SalesRepRecipient[] = [];
  for (const member of chosen) {
    const userId = String(member.userId || '').trim();
    if (!userId || seen.has(userId)) continue;
    seen.add(userId);
    recipients.push({ userId, email: quoteEmail(member.email), name: repLabel(member) });
  }
  return recipients;
}

function carrierOfferName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, ' ');
}

/** Same carrier, same rate, and the same pickup and delivery. A second TQL submit of that offer is not a new quote. */
export function sameCarrierOffer(
  a: Pick<FreightQuoteReply, 'carrierName' | 'amount' | 'pickupDate' | 'pickupTime' | 'deliveryDate' | 'deliveryTime'>,
  b: Pick<FreightQuoteReply, 'carrierName' | 'amount' | 'pickupDate' | 'pickupTime' | 'deliveryDate' | 'deliveryTime'>
): boolean {
  const name = carrierOfferName(a.carrierName);
  if (!name || name !== carrierOfferName(b.carrierName)) return false;
  if (Math.round(Number(a.amount) * 100) !== Math.round(Number(b.amount) * 100)) return false;
  return (
    a.pickupDate === b.pickupDate &&
    a.pickupTime === b.pickupTime &&
    a.deliveryDate === b.deliveryDate &&
    a.deliveryTime === b.deliveryTime
  );
}

function quoteStillOpen(quote: Pick<FreightQuoteReply, 'rejectedAt' | 'bookedAt'>): boolean {
  return !String(quote.rejectedAt || '').trim() && !String(quote.bookedAt || '').trim();
}

function quoteGroup(quote: Pick<FreightQuoteReply, 'rejectedAt' | 'bookedAt'>): 'open' | 'rejected' | 'booked' {
  if (String(quote.bookedAt || '').trim()) return 'booked';
  if (String(quote.rejectedAt || '').trim()) return 'rejected';
  return 'open';
}

/** Save a carrier submit. An open quote with the same offer is updated instead of listed again. */
export function recordCarrierQuote(
  quotes: FreightQuoteReply[],
  incoming: FreightQuoteReply
): { quotes: FreightQuoteReply[]; duplicate: boolean; saved: FreightQuoteReply } {
  const index = quotes.findIndex((quote) => quoteStillOpen(quote) && sameCarrierOffer(quote, incoming));
  if (index < 0) {
    return { quotes: [...quotes, incoming], duplicate: false, saved: incoming };
  }
  const saved: FreightQuoteReply = {
    ...quotes[index],
    email: incoming.email,
    phone: incoming.phone,
    note: incoming.note,
    submittedAt: incoming.submittedAt
  };
  const next = quotes.slice();
  next[index] = saved;
  return { quotes: next, duplicate: true, saved };
}

/** One row per open offer. The rate already chosen keeps its id. */
export function collapseSameCarrierQuotes(quotes: FreightQuoteReply[], chosenId = ''): FreightQuoteReply[] {
  const kept: FreightQuoteReply[] = [];
  for (const quote of quotes) {
    const index = kept.findIndex(
      (row) => quoteGroup(row) !== 'booked' && quoteGroup(row) === quoteGroup(quote) && sameCarrierOffer(row, quote)
    );
    if (index < 0) {
      kept.push(quote);
      continue;
    }
    const current = kept[index];
    const latest = quote.submittedAt >= current.submittedAt ? quote : current;
    const id = current.id === chosenId || quote.id === chosenId ? chosenId : latest.id;
    const base = id === current.id ? current : id === quote.id ? quote : latest;
    kept[index] = {
      ...base,
      id,
      email: latest.email,
      phone: latest.phone,
      note: latest.note,
      submittedAt: latest.submittedAt
    };
  }
  return kept;
}

/** The signed-in person who sent Get quotes. Carrier replies go to their email. */
export function quoteRequestRecipient(sender: {
  userId?: string;
  email?: string;
} | null | undefined): SalesRepRecipient | null {
  const userId = String(sender?.userId || '').trim();
  const email = quoteEmail(sender?.email);
  if (!userId || !email) return null;
  return { userId, email, name: email };
}

function quoteMoney(amount: number): string {
  return amount.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
}

/** Phone alert and email copy for a new carrier rate or a booked truck. */
export function freightRepNotice(input: {
  kind: 'quote' | 'booked';
  truckName: string;
  carrierName: string;
  amount: number;
  phone?: string;
  email?: string;
  pickupDate?: string;
  pickupTime?: string;
  etaDate?: string;
  etaTime?: string;
}): { title: string; subject: string; body: string; text: string } {
  const truck = input.truckName.trim() || 'Truck';
  const carrier = input.carrierName.trim() || 'A carrier';
  const rate = quoteMoney(input.amount);
  const phone = String(input.phone || '').trim();
  const email = String(input.email || '').trim();
  const when = (day?: string, time?: string) =>
    [day ? formatQuoteDay(day) : '', time ? formatQuoteTime(time) : ''].filter(Boolean).join(' at ');
  const title =
    input.kind === 'booked' ? `Truck booked · ${truck}` : `Quote received · ${truck}`;
  const pickup = when(input.pickupDate, input.pickupTime);
  const body =
    input.kind === 'booked'
      ? [
          `${carrier} booked ${truck} for ${rate}.`,
          pickup ? `Pickup ETA ${pickup}.` : ''
        ]
          .filter(Boolean)
          .join(' ')
      : [`${carrier} quoted ${rate} for ${truck}.`, phone ? `Cell ${phone}.` : '']
          .filter(Boolean)
          .join(' ');
  const text = [
    body,
    input.kind === 'booked' && phone ? `Cell: ${phone}` : '',
    email ? `Email: ${email}` : '',
    '',
    input.kind === 'booked' ? 'Open NurseryOS to see the truck.' : 'Open NurseryOS to review the rate.'
  ]
    .filter((line) => line !== '')
    .join('\n');
  return { title, subject: title, body, text };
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

/** Replaced with the real quote link when the email is sent. */
export const FREIGHT_QUOTE_LINK = '{{quoteLink}}';

export function freightRequestEmail(input: {
  nurseryName: string;
  truckName: string;
  truckType?: string;
  loadingDate: string;
  commodity?: string;
  treeTarp?: boolean;
  pickups?: string[];
  stops?: {
    customer?: string;
    address?: string;
    deliveryDate?: string;
    deliveryTime?: string;
    cutoffTime?: string;
  }[];
  weightLabel?: string;
  pickupTime?: string;
  notes?: string;
  url: string;
}): { subject: string; text: string } {
  const when = isQuoteDate(input.loadingDate) ? formatQuoteDay(input.loadingDate) : '';
  const pickupClock =
    input.pickupTime && isQuoteTime(input.pickupTime) ? formatQuoteTime(input.pickupTime) : '';
  const pickupWhen = [when ? `Pickup is ${when}` : '', pickupClock ? `at ${pickupClock}` : '']
    .filter(Boolean)
    .join(' ');
  const pickupLines = (input.pickups || [])
    .map((address) => address.trim())
    .filter(Boolean)
    .map((address, index) => `Pickup ${index + 1}\n${address}`);
  const dropLines = (input.stops || []).map((stop, index) => {
    const customer = String(stop.customer || 'Delivery').trim() || 'Delivery';
    const address = String(stop.address || '').trim();
    const deliveryDay =
      stop.deliveryDate && isQuoteDate(stop.deliveryDate) ? formatQuoteDay(stop.deliveryDate) : '';
    const deliveryClock =
      stop.deliveryTime && isQuoteTime(stop.deliveryTime) ? formatQuoteTime(stop.deliveryTime) : '';
    const cutoff =
      stop.cutoffTime && isQuoteTime(stop.cutoffTime) ? formatQuoteTime(stop.cutoffTime) : '';
    const deliveryLine = deliveryDay
      ? `Delivery: ${deliveryDay}${deliveryClock ? ` at ${deliveryClock}` : ''}`
      : deliveryClock
        ? `Delivery time: ${deliveryClock}`
        : '';
    return [
      `Drop ${index + 1}: ${customer}`,
      address,
      deliveryLine,
      cutoff ? `Receiver cutoff: ${cutoff}` : ''
    ]
      .filter(Boolean)
      .join('\n');
  });
  const facts = [
    `Truck: ${input.truckName}`,
    when ? `Loading: ${when}` : '',
    input.truckType?.trim() ? `Truck type: ${input.truckType.trim()}` : '',
    input.commodity?.trim() ? `Commodity: ${input.commodity.trim()}` : '',
    input.treeTarp ? 'Driver needs a tree tarp.' : '',
    input.weightLabel?.trim() ? `Weight: ${input.weightLabel.trim()}` : ''
  ].filter(Boolean);
  const notes = freightQuoteNotes(input.notes);
  const nursery = input.nurseryName.trim() || 'Nursery';
  const brand = /Co$/i.test(nursery) ? `${nursery}.` : nursery;
  const subject = [brand, 'Freight Quote', input.truckType?.trim(), input.truckName.trim()]
    .filter(Boolean)
    .join(' ');
  const text = [
    'Do not reply to this email. Click the link and enter your rate. A reply does not send a quote.',
    'Enter your rate here:',
    input.url,
    `${input.nurseryName} needs a rate for this truck.`,
    facts.join('\n'),
    ['Pickups', pickupWhen ? `${pickupWhen}.` : '', ...pickupLines].filter(Boolean).join('\n\n'),
    dropLines.length ? ['Drops', ...dropLines].join('\n\n') : '',
    notes ? `Notes\n${notes}` : '',
    'Enter your rate here:',
    input.url
  ]
    .filter(Boolean)
    .join('\n\n');
  return { subject, text };
}

/** Notes the nursery wants the carrier to see before quoting. */
export function freightQuoteNotes(value: unknown): string {
  return String(value || '')
    .replace(/\u0000/g, '')
    .trim()
    .slice(0, 1000);
}

export function freightRejectionReason(value: unknown): string {
  return String(value || '')
    .replace(/\u0000/g, '')
    .trim()
    .slice(0, 500);
}

export function freightRejectionEmail(input: {
  nurseryName: string;
  truckName: string;
  carrierName: string;
  reason: string;
}): { subject: string; text: string } {
  const subject = `We cannot use this truck — ${input.truckName}`;
  const text = [
    `${input.nurseryName} cannot use the truck quoted by ${input.carrierName}.`,
    `Reason: ${input.reason}`
  ].join('\n\n');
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
    'Do not reply to this email. Open the link to confirm the truck is booked.',
    `${input.nurseryName} accepted the rate from ${input.carrierName} for ${rate}.`,
    when ? `Pickup is ${when}.` : '',
    'Open this link to confirm the truck is booked and enter the pickup time:',
    input.url
  ]
    .filter(Boolean)
    .join('\n\n');
  return { subject, text };
}

/** Other carriers who quoted this truck, excluding the one whose rate was used. */
export function freightCoveredRecipients(
  quotes: { id: string; email?: string; carrierName?: string; rejectedAt?: string }[],
  chosenId: string
): { email: string; carrierName: string }[] {
  const chosen = quotes.find((quote) => quote.id === chosenId);
  const skip = new Set<string>();
  const chosenEmail = quoteEmail(chosen?.email);
  if (chosenEmail) skip.add(chosenEmail);
  const recipients: { email: string; carrierName: string }[] = [];
  for (const quote of quotes) {
    if (quote.id === chosenId || String(quote.rejectedAt || '').trim()) continue;
    const email = quoteEmail(quote.email);
    if (!email || skip.has(email)) continue;
    skip.add(email);
    recipients.push({
      email,
      carrierName: String(quote.carrierName || '').trim() || 'your company'
    });
  }
  return recipients;
}

export function freightCoveredEmail(input: {
  nurseryName: string;
  truckName: string;
  carrierName: string;
}): { subject: string; text: string } {
  const nursery = input.nurseryName.trim() || 'Nursery';
  const truck = input.truckName.trim() || 'this truck';
  const carrier = input.carrierName.trim() || 'your company';
  const subject = `This load is covered — ${truck}`;
  const text = [
    `${nursery} has covered the load on ${truck}.`,
    `Thank you for the quote from ${carrier}.`
  ].join('\n\n');
  return { subject, text };
}
