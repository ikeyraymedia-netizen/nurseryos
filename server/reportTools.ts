import { Type } from '@google/genai';
import { attachInvoiceOpenPaths, invoiceOpenPath, isMissingUnitCost, orderOpenPath } from '../src/lib/invoiceLinks';

/** Compact nursery records sent by the Reports screen; tools run exact math over these. */
export interface ReportLedger {
  documents?: LedgerDocument[];
  orders?: LedgerOrder[];
  inventory?: LedgerInventory[];
  vendorBills?: LedgerVendorBill[];
  trucks?: LedgerTruck[];
}

interface LedgerLine {
  plant: string;
  size: string;
  qty: number;
  price?: number | null;
  cost?: number | null;
  vendor?: string | null;
}

interface LedgerDocument {
  id?: string;
  type: 'invoice' | 'credit_memo' | 'estimate';
  number: string;
  customer: string;
  date: string;
  dueDate?: string | null;
  rep?: string | null;
  paymentStatus?: string | null;
  paidAt?: string | null;
  orderNumber?: string | null;
  poNumber?: string | null;
  subtotal: number;
  tax: number;
  freight: number;
  discount: number;
  total: number;
  lines: LedgerLine[];
}

interface LedgerOrderItem extends LedgerLine {
  loaded: number;
  pulled: number;
  /** True when this plant line has no cost greater than zero. Survives hiding dollar amounts. */
  missingCost?: boolean;
  /** Pounds for one plant of this size. Missing when the size has no container weight. */
  weightLbs?: number | null;
  invoiced?: number;
  notes?: string | null;
  isAddition?: boolean;
}

interface LedgerOrder {
  id?: string;
  orderNumber: string;
  customer: string;
  date: string;
  status: string;
  rep?: string | null;
  truck?: string | null;
  loadingDate?: string | null;
  directShip?: boolean;
  items: LedgerOrderItem[];
}

interface LedgerInventory {
  plant: string;
  size: string;
  qty: number;
  listPrice?: number | null;
  category?: string | null;
  location?: string | null;
  readyDate?: string | null;
  plantedDate?: string | null;
  source?: string | null;
}

interface LedgerVendorBill {
  vendor: string;
  billNumber: string;
  vendorInvoiceNumber?: string | null;
  date: string;
  dueDate?: string | null;
  status: string;
  paidAt?: string | null;
  paymentMethod?: string | null;
  total: number;
  lines: Array<{ item: string; size: string; qty: number; unitCost: number; category?: string | null }>;
}

interface LedgerTruckStop {
  customer: string;
  city: string;
}

interface LedgerTruck {
  name: string;
  status: string;
  loadingDate?: string | null;
  carrier?: string | null;
  rep?: string | null;
  /** Saved trailer name, such as "26' Box" or "53' Semi". */
  truckType?: string | null;
  directShip?: boolean;
  orderNumbers: string[];
  /** Ship-to cities in drop order. The first city is the first stop off the truck. */
  cities?: string[];
  stops?: LedgerTruckStop[];
}

/** Box is any type whose name contains "box". A semi is a 53' trailer or any type whose name contains "semi". */
export function truckEquipment(
  truckType: string | null | undefined
): 'semi' | 'box' | 'other' | 'untyped' {
  const name = String(truckType || '').trim();
  if (!name) return 'untyped';
  const lower = name.toLowerCase();
  if (lower === 'direct ship') return 'other';
  if (lower.includes('box')) return 'box';
  if (lower.includes('semi') || lower.startsWith('53')) return 'semi';
  return 'other';
}

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 200;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function tokens(text: string): string[] {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9#&\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

/** Every word of the filter appears in the value ("siteone baton" matches "SiteOne - Baton Rouge"). */
function textMatches(value: string | null | undefined, filter: unknown): boolean {
  const wanted = tokens(String(filter ?? ''));
  if (wanted.length === 0) return true;
  const hay = String(value || '').toLowerCase().replace(/[^a-z0-9#&\s]/g, ' ');
  return wanted.every((w) => hay.includes(w));
}

function normSize(size: string): string {
  const s = String(size || '').toLowerCase().replace(/\s+/g, '');
  const gal = s.match(/^#?(\d+)(g|gal|gallon)?$/);
  if (gal) return `#${gal[1]}`;
  if (s === 'flat' || s === 'flats' || s === 'trays') return 'tray';
  return s;
}

function sizeMatches(value: string, filter: unknown): boolean {
  if (filter == null || String(filter).trim() === '') return true;
  return normSize(value) === normSize(String(filter));
}

function inRange(date: string | null | undefined, from: unknown, to: unknown): boolean {
  const day = String(date || '').slice(0, 10);
  if (from && (!day || day < String(from))) return false;
  if (to && (!day || day > String(to))) return false;
  return true;
}

function limitOf(args: Record<string, any>): number {
  const n = Number(args.limit);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, Math.floor(n));
}

function weekKey(date: string): string {
  const day = String(date || '').slice(0, 10);
  const m = day.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return 'unknown';
  const dt = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  dt.setDate(dt.getDate() - dt.getDay());
  return `week of ${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}

function periodKey(date: string, groupBy: string): string {
  const day = String(date || '').slice(0, 10);
  if (!day) return 'unknown';
  if (groupBy === 'month') return day.slice(0, 7);
  if (groupBy === 'year') return day.slice(0, 4);
  if (groupBy === 'week') return weekKey(day);
  return day;
}

function distinctMatches<T>(items: T[], get: (item: T) => string | null | undefined): string[] {
  return [...new Set(items.map((i) => String(get(i) || '').trim()).filter(Boolean))].slice(0, 15);
}

type Bucket = {
  key: string;
  documents: Set<string>;
  documentIds: Set<string>;
  qty: number;
  revenue: number;
  cost: number;
  costKnownRevenue: number;
  total: number;
};

function bucketRow(b: Bucket) {
  const profit = b.costKnownRevenue - b.cost;
  const onlyId = b.documentIds.size === 1 ? [...b.documentIds][0] : '';
  return {
    key: b.key,
    ...(onlyId ? { openPath: invoiceOpenPath(onlyId) } : {}),
    documentCount: b.documents.size,
    qty: round2(b.qty),
    merchandiseRevenue: round2(b.revenue),
    documentTotal: round2(b.total),
    cost: round2(b.cost),
    profit: round2(profit),
    marginPct: b.costKnownRevenue > 0 ? round2((profit / b.costKnownRevenue) * 100) : null
  };
}

function sortRows(rows: ReturnType<typeof bucketRow>[], sortBy: string) {
  const by = sortBy || 'revenue';
  return rows.sort((a, b) => {
    if (by === 'key') return a.key.localeCompare(b.key);
    if (by === 'qty') return b.qty - a.qty;
    if (by === 'profit') return b.profit - a.profit;
    if (by === 'count') return b.documentCount - a.documentCount;
    if (by === 'total') return b.documentTotal - a.documentTotal;
    return b.merchandiseRevenue - a.merchandiseRevenue || b.documentTotal - a.documentTotal;
  });
}

function filterDocuments(ledger: ReportLedger, args: Record<string, any>): LedgerDocument[] {
  const types: string[] =
    Array.isArray(args.documentTypes) && args.documentTypes.length > 0
      ? args.documentTypes
      : ['invoice', 'credit_memo'];
  return (ledger.documents || []).filter(
    (d) =>
      types.includes(d.type) &&
      inRange(d.date, args.dateFrom, args.dateTo) &&
      textMatches(d.customer, args.customer) &&
      textMatches(d.rep || 'No sales rep', args.rep) &&
      (!args.paymentStatus || String(d.paymentStatus || 'unpaid') === String(args.paymentStatus)) &&
      (!args.documentNumber || textMatches(d.number, args.documentNumber))
  );
}

function lineMatches(line: LedgerLine, args: Record<string, any>): boolean {
  return (
    textMatches(line.plant, args.plant) &&
    sizeMatches(line.size, args.size) &&
    textMatches(line.vendor || '', args.vendor)
  );
}

function querySales(ledger: ReportLedger, args: Record<string, any>) {
  const docs = filterDocuments(ledger, args);
  const lineFilter = Boolean(args.plant || args.size || args.vendor);
  const groupBy = String(args.groupBy || 'none');
  const buckets = new Map<string, Bucket>();
  const bucket = (key: string): Bucket => {
    let b = buckets.get(key);
    if (!b) {
      b = {
        key,
        documents: new Set(),
        documentIds: new Set(),
        qty: 0,
        revenue: 0,
        cost: 0,
        costKnownRevenue: 0,
        total: 0
      };
      buckets.set(key, b);
    }
    return b;
  };
  const totals = bucket('__total__');
  buckets.delete('__total__');
  const matchedPlants = new Set<string>();
  const countedCustomers = new Set<string>();

  const docKey = (d: LedgerDocument): string | null => {
    switch (groupBy) {
      case 'customer':
        return d.customer || 'Unknown customer';
      case 'rep':
        return d.rep || 'No sales rep';
      case 'payment_status':
        return d.paymentStatus || 'unpaid';
      case 'document':
        return `${d.type === 'credit_memo' ? 'Credit memo' : d.type === 'estimate' ? 'Estimate' : 'Invoice'} ${d.number} · ${d.customer} · ${d.date}`;
      case 'day':
      case 'week':
      case 'month':
      case 'year':
        return periodKey(d.date, groupBy);
      case 'none':
        return 'all';
      default:
        return null;
    }
  };

  for (const d of docs) {
    const sign = d.type === 'credit_memo' ? -1 : 1;
    const docId = `${d.type}:${d.number}:${d.customer}`;
    let docMatched = !lineFilter;
    for (const line of d.lines || []) {
      if (lineFilter && !lineMatches(line, args)) continue;
      docMatched = true;
      matchedPlants.add(`${line.plant} ${line.size}`.trim());
      const qty = (Number(line.qty) || 0) * sign;
      const revenue = qty * (Number(line.price) || 0);
      const hasCost = line.cost != null && Number.isFinite(Number(line.cost));
      const cost = hasCost ? qty * Number(line.cost) : 0;
      const key =
        groupBy === 'plant'
          ? line.plant || 'Unknown plant'
          : groupBy === 'plant_size'
            ? `${line.plant} ${line.size}`.trim()
            : groupBy === 'vendor'
              ? line.vendor || 'No vendor'
              : docKey(d) || 'all';
      for (const b of [totals, bucket(key)]) {
        b.documents.add(docId);
        if (d.id) b.documentIds.add(d.id);
        b.qty += qty;
        b.revenue += revenue;
        if (hasCost) {
          b.cost += cost;
          b.costKnownRevenue += revenue;
        }
      }
    }
    if (docMatched && d.customer) countedCustomers.add(d.customer);
    if (docMatched && !lineFilter) {
      const key = docKey(d);
      totals.total += sign * (Number(d.total) || 0);
      if (key) bucket(key).total += sign * (Number(d.total) || 0);
      totals.documents.add(docId);
      if (d.id) totals.documentIds.add(d.id);
      if (key) {
        const row = bucket(key);
        row.documents.add(docId);
        if (d.id) row.documentIds.add(d.id);
      }
    }
  }

  const rows = sortRows([...buckets.values()].map(bucketRow), String(args.sortBy || ''));
  const limit = limitOf(args);
  return {
    filtersApplied: { ...args, documentTypes: args.documentTypes || ['invoice', 'credit_memo'] },
    notes: [
      'merchandiseRevenue = qty × unit price on lines (no tax/freight/discount). documentTotal = invoice grand totals (incl. tax, freight, discount) and is only filled when no plant/size/vendor filter is used.',
      'Credit memos are subtracted. Cost/profit only cover lines with a saved cost.'
    ],
    matchedCustomers: args.customer ? [...countedCustomers].slice(0, 15) : undefined,
    matchedPlants: lineFilter ? [...matchedPlants].slice(0, 20) : undefined,
    totals: bucketRow({ ...totals, key: 'total' }),
    rowCount: rows.length,
    rows: groupBy === 'none' ? [] : rows.slice(0, limit),
    rowsTruncated: rows.length > limit
  };
}

function listDocuments(ledger: ReportLedger, args: Record<string, any>) {
  const lineFilter = Boolean(args.plant || args.size || args.vendor);
  const docs = filterDocuments(ledger, {
    ...args,
    documentTypes:
      Array.isArray(args.documentTypes) && args.documentTypes.length > 0
        ? args.documentTypes
        : ['invoice', 'credit_memo', 'estimate']
  })
    .filter((d) => !lineFilter || (d.lines || []).some((l) => lineMatches(l, args)))
    .sort((a, b) => (args.sortBy === 'total' ? b.total - a.total : b.date.localeCompare(a.date)));
  const limit = limitOf(args);
  return {
    count: docs.length,
    totalOfListed: round2(
      docs.reduce((s, d) => s + (d.type === 'credit_memo' ? -1 : 1) * (Number(d.total) || 0), 0)
    ),
    documents: docs.slice(0, limit).map((d) => ({
      type: d.type,
      number: d.number,
      ...(d.id ? { openPath: invoiceOpenPath(d.id) } : {}),
      customer: d.customer,
      date: d.date,
      dueDate: d.dueDate || null,
      rep: d.rep || null,
      paymentStatus: d.type === 'invoice' ? d.paymentStatus || 'unpaid' : null,
      paidAt: d.paidAt || null,
      orderNumber: d.orderNumber || null,
      poNumber: d.poNumber || null,
      subtotal: d.subtotal,
      tax: d.tax,
      freight: d.freight,
      discount: d.discount,
      total: d.total,
      lines: args.includeLines
        ? (d.lines || []).filter((l) => !lineFilter || lineMatches(l, args))
        : undefined
    })),
    truncated: docs.length > limit
  };
}

/** Stamp each order line with the nursery's container weight so pound totals match the yard. */
export function applyContainerWeights(
  ledger: ReportLedger,
  weights: Array<{ id?: string; label?: string; weightLbs?: number }>
): ReportLedger {
  const usable = weights.filter((w) => Number(w.weightLbs) > 0);
  if (usable.length === 0) return ledger;
  const unit = (size: string): number | null => {
    const needle = String(size || '').trim().toLowerCase();
    if (!needle) return null;
    const match = usable.find(
      (w) =>
        String(w.id || '').toLowerCase() === needle ||
        String(w.label || '').toLowerCase() === needle
    );
    return match ? Number(match.weightLbs) : null;
  };
  return {
    ...ledger,
    orders: (ledger.orders || []).map((order) => ({
      ...order,
      items: (order.items || []).map((item) => ({
        ...item,
        weightLbs: unit(item.size)
      }))
    }))
  };
}

function lineWeightLbs(item: { weightLbs?: number | null }): number {
  const n = Number(item.weightLbs);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function ordersOnTruck(truck: LedgerTruck, orders: LedgerOrder[]): LedgerOrder[] {
  const numbers = new Set(truck.orderNumbers || []);
  return orders.filter((order) => {
    if (order.truck && order.truck !== truck.name) return false;
    return numbers.has(order.orderNumber) || order.truck === truck.name;
  });
}

function poundsForOrders(orders: LedgerOrder[]): {
  loadedLbs: number;
  orderLbs: number;
  unweightedLoadedQty: number;
} {
  let loadedLbs = 0;
  let orderLbs = 0;
  let unweightedLoadedQty = 0;
  for (const order of orders) {
    for (const item of order.items || []) {
      const unit = lineWeightLbs(item);
      const loaded = item.loaded || 0;
      if (!unit) {
        unweightedLoadedQty += loaded;
        continue;
      }
      loadedLbs += loaded * unit;
      orderLbs += (item.qty || 0) * unit;
    }
  }
  return {
    loadedLbs: round2(loadedLbs),
    orderLbs: round2(orderLbs),
    unweightedLoadedQty
  };
}

function lineNeedsCost(item: LedgerOrderItem): boolean {
  if ((Number(item.qty) || 0) <= 0) return false;
  if (item.missingCost === true) return true;
  if (item.missingCost === false) return false;
  return isMissingUnitCost(item.cost);
}

function orderNeedsCost(order: LedgerOrder): string[] {
  const plants: string[] = [];
  for (const item of order.items || []) {
    if (!lineNeedsCost(item)) continue;
    const label = `${item.plant || 'Plant'}${item.size ? ` ${item.size}` : ''}`.trim();
    if (label && !plants.includes(label)) plants.push(label);
  }
  return plants;
}

function queryOrders(ledger: ReportLedger, args: Record<string, any>) {
  const lineFilter = Boolean(args.plant || args.size || args.vendor);
  const orders = (ledger.orders || []).filter(
    (o) =>
      inRange(o.date, args.dateFrom, args.dateTo) &&
      inRange(o.loadingDate || '', args.loadingFrom, args.loadingTo) &&
      textMatches(o.customer, args.customer) &&
      textMatches(o.rep || 'No sales rep', args.rep) &&
      textMatches(o.truck || 'No truck', args.truck) &&
      (!args.status || o.status === args.status) &&
      (args.directShip == null || Boolean(o.directShip) === Boolean(args.directShip)) &&
      (!args.onlyUnfinished || o.status !== 'completed') &&
      (!args.missingCost || orderNeedsCost(o).length > 0) &&
      (!lineFilter || o.items.some((i) => lineMatches(i, args)))
  );
  const groupBy = String(args.groupBy || 'none');
  const rows = new Map<
    string,
    {
      key: string;
      orders: Set<string>;
      qty: number;
      loaded: number;
      pulled: number;
      value: number;
      loadedLbs: number;
      orderLbs: number;
      unweightedLoadedQty: number;
    }
  >();
  const total = {
    orders: new Set<string>(),
    qty: 0,
    loaded: 0,
    pulled: 0,
    value: 0,
    loadedLbs: 0,
    orderLbs: 0,
    unweightedLoadedQty: 0
  };
  for (const o of orders) {
    for (const i of o.items) {
      if (lineFilter && !lineMatches(i, args)) continue;
      const key =
        groupBy === 'customer'
          ? o.customer
          : groupBy === 'plant'
            ? i.plant
            : groupBy === 'plant_size'
              ? `${i.plant} ${i.size}`.trim()
              : groupBy === 'status'
                ? o.status
                : groupBy === 'truck'
                  ? o.truck || 'No truck'
                  : groupBy === 'rep'
                    ? o.rep || 'No sales rep'
                    : groupBy === 'vendor'
                      ? i.vendor || 'No vendor'
                      : groupBy === 'month'
                        ? periodKey(o.date, 'month')
                        : groupBy === 'loading_day'
                          ? o.loadingDate || 'No loading date'
                          : groupBy === 'order'
                            ? `${o.orderNumber} · ${o.customer}`
                            : 'all';
      const row =
        rows.get(key) || {
          key,
          orders: new Set<string>(),
          qty: 0,
          loaded: 0,
          pulled: 0,
          value: 0,
          loadedLbs: 0,
          orderLbs: 0,
          unweightedLoadedQty: 0
        };
      const unit = lineWeightLbs(i);
      const loaded = i.loaded || 0;
      for (const r of [row, total]) {
        r.orders.add(o.orderNumber + o.customer);
        r.qty += i.qty || 0;
        r.loaded += loaded;
        r.pulled += i.pulled || 0;
        r.value += (i.qty || 0) * (Number(i.price) || 0);
        if (!unit) r.unweightedLoadedQty += loaded;
        else {
          r.loadedLbs += loaded * unit;
          r.orderLbs += (i.qty || 0) * unit;
        }
      }
      rows.set(key, row);
    }
  }
  const limit = args.missingCost && !args.limit ? MAX_LIMIT : limitOf(args);
  const priced = orders.some((order) => order.items.some((item) => typeof item.price === 'number'));
  const shape = (r: {
    key: string;
    orders: Set<string>;
    qty: number;
    loaded: number;
    pulled: number;
    value: number;
    loadedLbs: number;
    orderLbs: number;
    unweightedLoadedQty: number;
  }) => ({
    key: r.key,
    orderCount: r.orders.size,
    qty: r.qty,
    loadedQty: r.loaded,
    pulledQty: r.pulled,
    remainingToLoad: Math.max(0, r.qty - r.loaded),
    loadedLbs: round2(r.loadedLbs),
    orderLbs: round2(r.orderLbs),
    unweightedLoadedQty: r.unweightedLoadedQty,
    ...(priced ? { pricedValue: round2(r.value) } : {})
  });
  const sorted = [...rows.values()].map(shape).sort((a, b) => b.qty - a.qty);
  return {
    filtersApplied: args,
    matchedCustomers: args.customer ? distinctMatches(orders, (o) => o.customer) : undefined,
    totals: shape({ key: 'total', ...total }),
    rows: groupBy === 'none' ? [] : sorted.slice(0, limit),
    rowsTruncated: sorted.length > limit,
    orders: args.includeOrders || args.missingCost
      ? orders
          .sort((a, b) => b.date.localeCompare(a.date))
          .slice(0, limit)
          .map((o) => ({
            ...o,
            ...(o.id ? { openPath: orderOpenPath(o.id) } : {}),
            items: o.items
              .filter((i) => !lineFilter || lineMatches(i, args))
              .map((item) => {
                const next = { ...item };
                if (typeof next.price !== 'number') delete next.price;
                if (typeof next.cost !== 'number') delete next.cost;
                return next;
              })
          }))
      : undefined
  };
}

function dayKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function shiftDay(day: string, days: number): string {
  const match = day.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return day;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  date.setDate(date.getDate() + days);
  return dayKey(date);
}

function sundayOf(day: string): string {
  const match = day.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return day;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  date.setDate(date.getDate() - date.getDay());
  return dayKey(date);
}

/** Orders whose plant lines still have no cost, with a link to open each order. */
export function sageMissingCostAnswer(ledger: ReportLedger, question: string): string | null {
  const q = question.toLowerCase();
  const aboutCost = /\bcosts?\b/.test(q);
  const aboutGap =
    /\b(without|missing|no|need|needs|forgot|missed|blank|empty|lack|lacking)\b/.test(q) ||
    /\bdon'?t have\b|\bdo not have\b|\bhasn'?t\b|\bhaven'?t\b/.test(q);
  const aboutOrders = /\b(orders?|invoices?)\b/.test(q);
  if (!(aboutCost && aboutGap && aboutOrders)) return null;

  const hits = (ledger.orders || [])
    .map((order) => ({ order, plants: orderNeedsCost(order) }))
    .filter((row) => row.plants.length > 0)
    .sort((a, b) => String(b.order.date).localeCompare(String(a.order.date)));
  if (hits.length === 0) return 'Every order already has a cost on its plants.';

  const shown = hits.slice(0, MAX_LIMIT);
  const lines = shown.map(({ order, plants }) => {
    const names = plants.slice(0, 3).join(', ');
    const more = plants.length > 3 ? `, and ${plants.length - 3} more` : '';
    const path = order.id ? ` (${orderOpenPath(order.id)})` : '';
    const truck = order.truck ? ` · ${order.truck}` : '';
    return `- ${order.orderNumber} · ${order.customer}${truck} · ${names}${more}${path}`;
  });
  const extra =
    hits.length > shown.length
      ? `\n${hits.length - shown.length} more orders also need a cost.`
      : '';
  const noun = hits.length === 1 ? 'order still needs' : 'orders still need';
  return `${hits.length} ${noun} a cost. Open one and type the cost on the plant line.\n${lines.join('\n')}${extra}`;
}

/** Who ordered a plant. Null when the question is not that kind of lookup. */
export function sageOrdersAnswer(ledger: ReportLedger, question: string, today: string): string | null {
  const text = question.trim().replace(/\?+$/, '');
  const asked = text.match(/^(?:who|which customers?)\s+(?:had|has|have|ordered|got)\s+(.+)$/i);
  if (!asked) return null;
  let rest = asked[1].trim();
  let period = '';
  const periodMatch = rest.match(/\b(this week|last week|this month|today)\b/i);
  if (periodMatch) {
    period = periodMatch[1].toLowerCase();
    rest = rest.replace(periodMatch[0], ' ');
  }
  const plant = rest.replace(/\bon\s+orders?\b/gi, ' ').replace(/\s+/g, ' ').trim();
  if (plant.length < 3) return null;

  const day = /^\d{4}-\d{2}-\d{2}$/.test(today) ? today : dayKey(new Date());
  let from = '';
  let to = '';
  let when = 'on orders';
  if (period === 'today') {
    from = to = day;
    when = 'today';
  } else if (period === 'this month') {
    from = `${day.slice(0, 8)}01`;
    to = day;
    when = 'this month';
  } else if (period === 'last week') {
    from = shiftDay(sundayOf(day), -7);
    to = shiftDay(from, 6);
    when = 'last week';
  } else if (period === 'this week') {
    from = sundayOf(day);
    to = day;
    when = 'this week';
  }

  const names = new Set<string>();
  const byCustomer = new Map<string, number>();
  for (const order of ledger.orders || []) {
    const created = inRange(order.date, from, to);
    const loading = inRange(order.loadingDate || '', from, to);
    if (from && !created && !loading) continue;
    for (const item of order.items || []) {
      if (!textMatches(item.plant, plant)) continue;
      names.add(item.plant);
      byCustomer.set(order.customer, (byCustomer.get(order.customer) || 0) + (item.qty || 0));
    }
  }
  const shown = plant.charAt(0).toUpperCase() + plant.slice(1);
  if (byCustomer.size === 0) return `No order ${when} has ${shown}.`;
  const rows = [...byCustomer.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const who = rows.map(([customer, qty]) => `${customer} (${qty})`).join(', ');
  const matched = [...names].filter((name) => name.toLowerCase() !== plant.toLowerCase());
  const named = matched.length ? ` Plant name on the order: ${matched.join(', ')}.` : '';
  return `${shown} ${when}: ${who}.${named}`;
}

const RECORD_STOP = new Set([
  'who', 'what', 'which', 'when', 'where', 'had', 'have', 'has', 'the', 'this', 'week', 'today',
  'month', 'last', 'orders', 'order', 'trucks', 'truck', 'still', 'loading', 'loaded', 'sales',
  'revenue', 'profit', 'much', 'many', 'did', 'does', 'for', 'and', 'with', 'from', 'that', 'are',
  'was', 'were', 'on', 'in', 'of', 'a', 'an', 'to', 'me', 'our', 'we', 'show', 'list', 'please',
  'inventory', 'hand', 'customers', 'customer', 'about', 'any', 'all'
]);

function recordWords(question: string): string[] {
  return [
    ...new Set(
      question
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((word) => word.length > 2 && !RECORD_STOP.has(word))
    )
  ];
}

function periodOf(question: string, today: string): { from: string; to: string; when: string } {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(today) ? today : dayKey(new Date());
  const text = question.toLowerCase();
  if (/\btoday\b/.test(text)) return { from: day, to: day, when: 'today' };
  if (/\bthis month\b/.test(text)) return { from: `${day.slice(0, 8)}01`, to: day, when: 'this month' };
  if (/\blast week\b/.test(text)) {
    const from = shiftDay(sundayOf(day), -7);
    return { from, to: shiftDay(from, 6), when: 'last week' };
  }
  if (/\bthis week\b/.test(text)) return { from: sundayOf(day), to: day, when: 'this week' };
  return { from: '', to: '', when: '' };
}

function money(amount: number): string {
  return amount.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
}

/**
 * Answers a Sage question from the nursery records already on the request.
 * How-to questions are handled separately. This does not call a model.
 */
export function sageAnswerAll(
  ledger: ReportLedger,
  question: string,
  today: string,
  options: { sales?: boolean; missingCost?: boolean } = {}
): string | null {
  const text = question.trim();
  if (!text) return null;
  if (options.missingCost) {
    const missingCost = sageMissingCostAnswer(ledger, text);
    if (missingCost) return missingCost;
  }
  const ordersHit = sageOrdersAnswer(ledger, text, today);
  if (ordersHit) return ordersHit;

  const q = text.toLowerCase();
  const period = periodOf(text, today);
  const words = recordWords(text);
  const wantsSales = /\b(sales|revenue|profit)\b/.test(q) || /\bhow much\b/.test(q);
  const wantsTrucks = /\btrucks?\b/.test(q) || /\bloading\b/.test(q);
  const wantsInventory = /\binventory\b/.test(q) || /\bon hand\b/.test(q);

  if (wantsSales) {
    if (!options.sales) return 'Sales are not on this account.';
    const sales = querySales(ledger, {
      dateFrom: period.from || undefined,
      dateTo: period.to || undefined,
      groupBy: 'customer',
      limit: 12
    });
    const when = period.when || 'in the records';
    const total = sales.totals.documentTotal;
    if (!sales.rowCount) return `No sales ${when}.`;
    const lines = sales.rows
      .slice(0, 12)
      .map((row) => `${row.key} (${money(row.documentTotal)})`)
      .join(', ');
    return `Sales ${when}: ${money(total)}. ${lines}.`;
  }

  if (wantsTrucks) {
    const day = /^\d{4}-\d{2}-\d{2}$/.test(today) ? today : dayKey(new Date());
    const unfinished = /\bstill\b|\bloading\b/.test(q);
    const trucks = (ledger.trucks || []).filter((truck) => {
      if (unfinished && truck.status === 'completed') return false;
      if (period.from) {
        if (!inRange(truck.loadingDate || '', period.from, period.to)) return false;
      } else if (unfinished) {
        const loadingToday = String(truck.loadingDate || '').slice(0, 10) === day;
        if (truck.status !== 'loading' && !loadingToday) return false;
      }
      if (words.length === 0) return true;
      const blob = `${truck.name} ${truck.carrier || ''} ${truckCities(truck).join(' ')} ${truck.truckType || ''}`;
      return words.some((word) => textMatches(blob, word));
    });
    const when = period.when ? ` ${period.when}` : '';
    if (trucks.length === 0) return `No trucks match that${when}.`;
    const lines = trucks
      .slice(0, 15)
      .map((truck) => {
        const cities = truckCities(truck).slice(0, 3).join(', ');
        return `${truck.name} (${truck.status}${cities ? `, ${cities}` : ''})`;
      })
      .join(', ');
    const more = trucks.length > 15 ? ` and ${trucks.length - 15} more` : '';
    return `Trucks${when}: ${lines}${more}.`;
  }

  if (wantsInventory) {
    const plants = (ledger.inventory || []).filter(
      (plant) => words.length === 0 || words.some((word) => textMatches(plant.plant, word) || textMatches(plant.size, word))
    );
    if (plants.length === 0) return 'Nothing in inventory matches that.';
    const lines = plants
      .slice(0, 12)
      .map((plant) => `${plant.plant} ${plant.size} (${plant.qty})`.trim())
      .join(', ');
    return `Inventory: ${lines}.`;
  }

  if (words.length === 0) {
    return 'Ask who ordered a plant, which trucks are loading, what is on hand, or what sales are.';
  }

  const hits: string[] = [];
  const seen = new Set<string>();
  for (const order of ledger.orders || []) {
    for (const item of order.items || []) {
      const blob = `${item.plant} ${order.customer} ${order.truck || ''}`;
      if (!words.some((word) => textMatches(blob, word))) continue;
      const line = `${order.customer}: ${item.plant} ${item.size} × ${item.qty}`.trim();
      if (seen.has(line)) continue;
      seen.add(line);
      hits.push(line);
      if (hits.length >= 12) break;
    }
    if (hits.length >= 12) break;
  }
  if (hits.length === 0) return `Nothing in the orders matches ${words.join(' ')}.`;
  return hits.join('. ') + '.';
}

function queryInventory(ledger: ReportLedger, args: Record<string, any>) {
  const items = (ledger.inventory || []).filter(
    (p) =>
      textMatches(p.plant, args.plant) &&
      sizeMatches(p.size, args.size) &&
      textMatches(p.category || '', args.category) &&
      textMatches(p.location || '', args.location) &&
      (args.minQty == null || p.qty >= Number(args.minQty)) &&
      (args.maxQty == null || p.qty <= Number(args.maxQty)) &&
      (!args.readyBy || (p.readyDate && p.readyDate <= String(args.readyBy)))
  );
  const sortBy = String(args.sortBy || 'qty');
  items.sort((a, b) =>
    sortBy === 'name'
      ? a.plant.localeCompare(b.plant)
      : sortBy === 'ready'
        ? String(a.readyDate || '9999').localeCompare(String(b.readyDate || '9999'))
        : sortBy === 'qty_asc'
          ? a.qty - b.qty
          : b.qty - a.qty
  );
  const limit = limitOf(args);
  const priced = items.some((plant) => typeof plant.listPrice === 'number');
  return {
    count: items.length,
    totalQty: items.reduce((s, p) => s + (p.qty || 0), 0),
    ...(priced
      ? {
          totalListValue: round2(
            items.reduce((s, p) => s + (p.qty || 0) * (Number(p.listPrice) || 0), 0)
          )
        }
      : {}),
    items: items.slice(0, limit).map((plant) => {
      if (priced) return plant;
      const next = { ...plant };
      delete next.listPrice;
      return next;
    }),
    truncated: items.length > limit
  };
}

function queryVendorBills(ledger: ReportLedger, args: Record<string, any>) {
  const bills = (ledger.vendorBills || []).filter(
    (b) =>
      inRange(b.date, args.dateFrom, args.dateTo) &&
      inRange(b.paidAt || '', args.paidFrom, args.paidTo) &&
      textMatches(b.vendor, args.vendor) &&
      (!args.status || b.status === args.status) &&
      (!args.item || b.lines.some((l) => textMatches(l.item, args.item))) &&
      (!args.category || b.lines.some((l) => textMatches(l.category || '', args.category)))
  );
  const groupBy = String(args.groupBy || 'none');
  const rows = new Map<string, { key: string; bills: number; total: number }>();
  for (const b of bills) {
    const key =
      groupBy === 'vendor'
        ? b.vendor
        : groupBy === 'month'
          ? periodKey(b.date, 'month')
          : groupBy === 'status'
            ? b.status
            : groupBy === 'bill'
              ? `${b.billNumber} · ${b.vendor} · ${b.date}`
              : 'all';
    const row = rows.get(key) || { key, bills: 0, total: 0 };
    row.bills += 1;
    row.total += Number(b.total) || 0;
    rows.set(key, row);
  }
  const limit = limitOf(args);
  const sorted = [...rows.values()]
    .map((r) => ({ ...r, total: round2(r.total) }))
    .sort((a, b) => b.total - a.total);
  return {
    available: Array.isArray(ledger.vendorBills),
    matchedVendors: args.vendor ? distinctMatches(bills, (b) => b.vendor) : undefined,
    billCount: bills.length,
    total: round2(bills.reduce((s, b) => s + (Number(b.total) || 0), 0)),
    rows: groupBy === 'none' ? [] : sorted.slice(0, limit),
    bills: args.includeBills
      ? bills.sort((a, b) => b.date.localeCompare(a.date)).slice(0, limit)
      : undefined
  };
}

function truckCities(truck: LedgerTruck): string[] {
  const listed = (truck.cities || []).map((city) => String(city || '').trim()).filter(Boolean);
  if (listed.length > 0) return listed;
  const seen = new Set<string>();
  const fromStops: string[] = [];
  for (const stop of truck.stops || []) {
    const city = String(stop.city || '').trim();
    const key = city.toLowerCase();
    if (!city || seen.has(key)) continue;
    seen.add(key);
    fromStops.push(city);
  }
  return fromStops;
}

function queryTrucks(ledger: ReportLedger, args: Record<string, any>) {
  const orders = ledger.orders || [];
  const equipmentFilter = String(args.equipment || '');
  const trucks = (ledger.trucks || [])
    .filter((t) => {
      const equipment = truckEquipment(t.truckType);
      const cities = truckCities(t).join(' ');
      return (
        inRange(t.loadingDate || '', args.loadingFrom, args.loadingTo) &&
        (!args.status || t.status === args.status) &&
        textMatches(t.name, args.name) &&
        textMatches(t.truckType || '', args.truckType) &&
        textMatches(cities, args.city) &&
        (!equipmentFilter || equipment === equipmentFilter)
      );
    })
    .map((truck) => ({
      ...truck,
      truckType: truck.truckType || null,
      equipment: truckEquipment(truck.truckType),
      cities: truckCities(truck),
      ...poundsForOrders(ordersOnTruck(truck, orders))
    }))
    .sort((a, b) => b.loadedLbs - a.loadedLbs || a.name.localeCompare(b.name));
  const citySeen = new Set<string>();
  const cities: string[] = [];
  const totals = trucks.reduce(
    (sum, truck) => {
      sum.loadedLbs += truck.loadedLbs;
      sum.orderLbs += truck.orderLbs;
      sum.unweightedLoadedQty += truck.unweightedLoadedQty;
      if (truck.equipment === 'semi') sum.semiCount += 1;
      else if (truck.equipment === 'box') sum.boxCount += 1;
      else if (truck.equipment === 'untyped') sum.untypedCount += 1;
      else sum.otherCount += 1;
      for (const city of truck.cities) {
        const key = city.toLowerCase();
        if (citySeen.has(key)) continue;
        citySeen.add(key);
        cities.push(city);
      }
      return sum;
    },
    {
      truckCount: trucks.length,
      semiCount: 0,
      boxCount: 0,
      otherCount: 0,
      untypedCount: 0,
      loadedLbs: 0,
      orderLbs: 0,
      unweightedLoadedQty: 0
    }
  );
  totals.loadedLbs = round2(totals.loadedLbs);
  totals.orderLbs = round2(totals.orderLbs);
  const groupBy = String(args.groupBy || 'none');
  const grouped = new Map<
    string,
    { key: string; truckCount: number; loadedLbs: number; orderLbs: number; unweightedLoadedQty: number }
  >();
  const addGroup = (key: string, truck: (typeof trucks)[number]) => {
    const row = grouped.get(key) || {
      key,
      truckCount: 0,
      loadedLbs: 0,
      orderLbs: 0,
      unweightedLoadedQty: 0
    };
    row.truckCount += 1;
    row.loadedLbs += truck.loadedLbs;
    row.orderLbs += truck.orderLbs;
    row.unweightedLoadedQty += truck.unweightedLoadedQty;
    grouped.set(key, row);
  };
  if (groupBy === 'day' || groupBy === 'week' || groupBy === 'truck' || groupBy === 'status' || groupBy === 'type' || groupBy === 'equipment') {
    for (const truck of trucks) {
      const key =
        groupBy === 'day'
          ? truck.loadingDate || 'No loading date'
          : groupBy === 'week'
            ? weekKey(truck.loadingDate || '')
            : groupBy === 'status'
              ? truck.status
              : groupBy === 'type'
                ? truck.truckType || 'No truck type'
                : groupBy === 'equipment'
                  ? truck.equipment
                  : truck.name;
      addGroup(key, truck);
    }
  } else if (groupBy === 'city') {
    for (const truck of trucks) {
      const destinations = truck.cities.length > 0 ? truck.cities : ['City not on file'];
      for (const city of destinations) addGroup(city, truck);
    }
  }
  const limit = limitOf(args);
  const rows = [...grouped.values()]
    .map((row) => ({
      ...row,
      loadedLbs: round2(row.loadedLbs),
      orderLbs: round2(row.orderLbs)
    }))
    .sort((a, b) => b.loadedLbs - a.loadedLbs || a.key.localeCompare(b.key));
  return {
    count: trucks.length,
    totals: { ...totals, cities: cities.slice(0, 80), citiesTruncated: cities.length > 80 },
    rows: groupBy === 'none' ? [] : rows.slice(0, limit),
    rowsTruncated: rows.length > limit,
    trucks: trucks.slice(0, limit),
    truncated: trucks.length > limit
  };
}

const STR = { type: Type.STRING };
const DATE = (description: string) => ({ type: Type.STRING, description });
const LIMIT = { type: Type.INTEGER, description: `Max rows to return (default ${DEFAULT_LIMIT}, max ${MAX_LIMIT}).` };

export const REPORT_TOOL_DECLARATIONS = [
  {
    name: 'query_sales',
    description:
      'Exact sales / quantity / cost / profit totals from saved invoices (minus credit memos), optionally filtered and grouped. Use for any sales, revenue, units sold, best sellers, profit, or customer/plant/rep/date breakdown question.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        dateFrom: DATE('Inclusive start date YYYY-MM-DD (invoice date).'),
        dateTo: DATE('Inclusive end date YYYY-MM-DD.'),
        customer: { type: Type.STRING, description: 'Customer name words, e.g. "siteone baton rouge".' },
        rep: { type: Type.STRING, description: 'Sales rep name words.' },
        plant: { type: Type.STRING, description: 'Plant name words, e.g. "adagio" or "limelight".' },
        size: { type: Type.STRING, description: 'Container size like "#3", "3g", "tray", "B&B".' },
        vendor: { type: Type.STRING, description: 'Line vendor words.' },
        paymentStatus: { type: Type.STRING, enum: ['paid', 'pending', 'unpaid'] },
        documentTypes: {
          type: Type.ARRAY,
          items: { type: Type.STRING, enum: ['invoice', 'credit_memo', 'estimate'] },
          description: 'Defaults to invoices + credit memos. Use ["estimate"] only for quote questions.'
        },
        groupBy: {
          type: Type.STRING,
          enum: ['none', 'customer', 'plant', 'plant_size', 'rep', 'vendor', 'day', 'week', 'month', 'year', 'payment_status', 'document']
        },
        sortBy: { type: Type.STRING, enum: ['revenue', 'total', 'qty', 'profit', 'count', 'key'] },
        limit: LIMIT
      }
    }
  },
  {
    name: 'list_documents',
    description:
      'List individual invoices, credit memos, or estimates (number, customer, date, totals, payment status, optionally line items). Each row includes openPath. Use to show specific documents, unpaid/overdue invoices, or details.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        documentTypes: {
          type: Type.ARRAY,
          items: { type: Type.STRING, enum: ['invoice', 'credit_memo', 'estimate'] }
        },
        dateFrom: DATE('Inclusive start date YYYY-MM-DD.'),
        dateTo: DATE('Inclusive end date YYYY-MM-DD.'),
        customer: STR,
        rep: STR,
        plant: STR,
        size: STR,
        vendor: STR,
        documentNumber: STR,
        paymentStatus: { type: Type.STRING, enum: ['paid', 'pending', 'unpaid'] },
        includeLines: { type: Type.BOOLEAN },
        sortBy: { type: Type.STRING, enum: ['date', 'total'] },
        limit: LIMIT
      }
    }
  },
  {
    name: 'query_orders',
    description:
      'Plant orders (what customers ordered, loading/pulling progress, trucks, direct ships, and pounds). loadedLbs is loaded quantity times container weight, already summed in totals. Filter loadingFrom/loadingTo for pounds loaded on trucks that day. groupBy "truck" or "loading_day" for a breakdown. Do not multiply quantities by weight yourself. Set missingCost true to list orders that still need a cost. Each of those orders includes openPath; copy it onto that order line.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        dateFrom: DATE('Order created on/after YYYY-MM-DD.'),
        dateTo: DATE('Order created on/before YYYY-MM-DD.'),
        loadingFrom: DATE('Truck loading date on/after YYYY-MM-DD.'),
        loadingTo: DATE('Truck loading date on/before YYYY-MM-DD.'),
        customer: STR,
        rep: STR,
        truck: STR,
        plant: STR,
        size: STR,
        vendor: STR,
        status: { type: Type.STRING, enum: ['pending', 'loading', 'completed'] },
        directShip: { type: Type.BOOLEAN },
        onlyUnfinished: { type: Type.BOOLEAN },
        missingCost: {
          type: Type.BOOLEAN,
          description: 'True when the question is which orders or invoices still have no cost saved.'
        },
        groupBy: {
          type: Type.STRING,
          enum: ['none', 'customer', 'plant', 'plant_size', 'status', 'truck', 'rep', 'vendor', 'month', 'loading_day', 'order']
        },
        includeOrders: { type: Type.BOOLEAN },
        limit: LIMIT
      }
    }
  },
  {
    name: 'query_inventory',
    description: 'Live inventory on hand (quantity, list price, category, location, ready date).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        plant: STR,
        size: STR,
        category: STR,
        location: STR,
        minQty: { type: Type.NUMBER },
        maxQty: { type: Type.NUMBER },
        readyBy: DATE('Ready on/before YYYY-MM-DD.'),
        sortBy: { type: Type.STRING, enum: ['qty', 'qty_asc', 'name', 'ready'] },
        limit: LIMIT
      }
    }
  },
  {
    name: 'query_vendor_bills',
    description:
      'Vendor bills / purchasing spend (what we owe or paid vendors). Filter by vendor, status, bill date, paid date, line item or category.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        vendor: STR,
        status: STR,
        dateFrom: DATE('Bill date on/after YYYY-MM-DD.'),
        dateTo: DATE('Bill date on/before YYYY-MM-DD.'),
        paidFrom: DATE('Paid on/after YYYY-MM-DD.'),
        paidTo: DATE('Paid on/before YYYY-MM-DD.'),
        item: STR,
        category: STR,
        groupBy: { type: Type.STRING, enum: ['none', 'vendor', 'month', 'status', 'bill'] },
        includeBills: { type: Type.BOOLEAN },
        limit: LIMIT
      }
    }
  },
  {
    name: 'query_trucks',
    description:
      'Trucks, trailer type, destination cities, and pounds loaded. loadedLbs is loaded quantity times each size\'s container weight, already summed. For "how many pounds were loaded across all trucks that day", set loadingFrom and loadingTo to that day and use totals.loadedLbs (every matching truck, not just the page). For how many semis and box trucks ran, and which cities they went to, set loadingFrom and loadingTo and read totals.semiCount, totals.boxCount, and totals.cities. Each truck lists cities and stops in drop order. A box truck is a type whose name contains "box". A semi is a 53\' trailer or a type whose name contains "semi" (53\' Semi, 53\' Refer, Semi Flatbed). Goosenecks, hotshots, and direct ships are other, not semis or box trucks. untypedCount is trucks with no type saved. orderLbs is the full order weight. groupBy "week", "type", "equipment", "city", "truck", or "day" for a breakdown. A city row can include the same truck as another city when that truck has more than one drop, so do not add city rows together. unweightedLoadedQty is loaded plants whose size has no weight on file and is excluded from loadedLbs.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        name: STR,
        truckType: { type: Type.STRING, description: 'Trailer name words, such as "box" or "53 semi".' },
        equipment: { type: Type.STRING, enum: ['semi', 'box', 'other', 'untyped'] },
        city: { type: Type.STRING, description: 'Destination city words, such as "jasper" or "milton ga".' },
        status: { type: Type.STRING, enum: ['pending', 'loading', 'completed'] },
        loadingFrom: DATE('Loading date on/after YYYY-MM-DD. For one day, set this and loadingTo to that date. For a week, set the Sunday and Saturday.'),
        loadingTo: DATE('Loading date on/before YYYY-MM-DD.'),
        groupBy: { type: Type.STRING, enum: ['none', 'truck', 'day', 'week', 'status', 'type', 'equipment', 'city'] },
        limit: LIMIT
      }
    }
  }
];

export interface ReportConversationInput {
  nursery: string;
  question: string;
  history: unknown;
  overview: unknown;
  ledger: ReportLedger;
  today?: unknown;
  timeZone?: unknown;
  /** Tool names this user is allowed to call. Omitted means every report tool. */
  allowedTools?: string[];
  /** Extra system-instruction limit. Empty for full reports access. */
  scopeNote?: string;
  /** How-to guide. Present when the question is for Ask Sage. */
  guide?: string;
  /** Refuse revenue, prices, and balances. Set for roles that cannot see invoices or reports. */
  hideMoney?: boolean;
  /** Screen the person is looking at, such as trucks or reports. */
  screen?: string;
  /** The question is how to use NurseryOS, so the answer comes from the screens. */
  howTo?: boolean;
  /** Plain steps from the matching screen. Sent back if the model refuses. */
  howToDraft?: string;
  /** Bayou State only: tell the assistant to list orders that still need a cost. */
  listMissingCost?: boolean;
}

export interface ReportAccess {
  orders: boolean;
  trucks: boolean;
  inventory: boolean;
  invoices: boolean;
  pricing: boolean;
  profit: boolean;
  vendorBills: boolean;
  vendors: boolean;
  directShip: boolean;
}

export function reportAccessFor(permissions: {
  canViewReports: boolean;
  canViewOrders: boolean;
  canViewTrucks: boolean;
  canViewInventory: boolean;
  canViewInvoices: boolean;
  canViewPricing: boolean;
  canViewProfit: boolean;
  canViewPurchasingDesk: boolean;
  canUseVendors: boolean;
  canViewDirectShipOrders: boolean;
}): ReportAccess {
  const reports = permissions.canViewReports;
  return {
    orders: reports || permissions.canViewOrders,
    trucks: reports || permissions.canViewTrucks,
    inventory: reports || permissions.canViewInventory,
    invoices: permissions.canViewInvoices,
    pricing: permissions.canViewPricing,
    profit: permissions.canViewProfit,
    vendorBills: permissions.canViewPurchasingDesk,
    vendors: reports || permissions.canUseVendors,
    directShip: permissions.canViewDirectShipOrders
  };
}

function withoutMoney<T extends Record<string, unknown>>(
  row: T,
  access: ReportAccess,
  fields: { price?: boolean; cost?: boolean; vendor?: boolean }
): T {
  const next = { ...row };
  if (fields.price && !access.pricing) delete next.price;
  if (fields.price && !access.pricing) delete next.listPrice;
  if (fields.cost && !access.profit) delete next.cost;
  if (fields.vendor && !access.vendors) delete next.vendor;
  return next;
}

/** Drop ledger sections and money fields this role cannot see. */
export function scopeReportLedger(ledger: ReportLedger, access: ReportAccess): ReportLedger {
  const orders = access.orders
    ? (ledger.orders || [])
        .filter((order) => access.directShip || !order.directShip)
        .map((order) => ({
          ...order,
          items: (order.items || []).map((item) =>
            withoutMoney(item, access, { price: true, cost: true, vendor: true })
          )
        }))
    : [];
  const orderNumbers = new Set(orders.map((order) => order.orderNumber));
  return {
    documents: access.invoices
      ? (ledger.documents || []).map((doc) => ({
          ...doc,
          lines: (doc.lines || []).map((line) =>
            withoutMoney(line, access, { price: true, cost: true, vendor: true })
          )
        }))
      : [],
    orders,
    trucks: access.trucks
      ? (ledger.trucks || [])
          .filter((truck) => access.directShip || !truck.directShip)
          .map((truck) => ({
            ...truck,
            orderNumbers: (truck.orderNumbers || []).filter((number) => orderNumbers.has(number))
          }))
      : [],
    inventory: access.inventory
      ? (ledger.inventory || []).map((plant) =>
          withoutMoney(plant, access, { price: true })
        )
      : [],
    vendorBills: access.vendorBills ? ledger.vendorBills || [] : undefined
  };
}

export function reportToolNames(access: ReportAccess): string[] {
  const names: string[] = [];
  if (access.invoices) names.push('query_sales', 'list_documents');
  if (access.orders) names.push('query_orders');
  if (access.inventory) names.push('query_inventory');
  if (access.vendorBills) names.push('query_vendor_bills');
  if (access.trucks) names.push('query_trucks');
  return names;
}

export function reportScopeNote(access: ReportAccess): string {
  if (access.invoices && access.pricing) return '';
  const allowed = [
    access.trucks
      ? 'trucks (status, loading date, trailer type, destination cities, which orders are on them, and pounds loaded)'
      : '',
    access.orders
      ? 'plant orders (quantities, pulled, loaded, pounds, status, truck, plant, and size)'
      : '',
    access.inventory ? 'inventory on hand (plant, size, quantity, location, and ready date)' : '',
    access.vendorBills ? 'vendor bills' : '',
    access.invoices ? 'invoices and sales' : ''
  ].filter(Boolean);
  return [
    `Access limit: answer only about ${allowed.join('; ')}.`,
    'A customer name on an order or truck may be used to identify that load.',
    'Do not answer about invoices, payments, prices, costs, profit, customer accounts, balances, or amounts owed.',
    'If asked for any of that, say it is not available on this account.',
    'Do not estimate dollar amounts.'
  ].join(' ');
}

export function scopeReportOverview(overview: unknown, ledger: ReportLedger, access: ReportAccess) {
  if (access.invoices && overview && typeof overview === 'object') return overview;
  return {
    summary: {
      orders: access.orders ? ledger.orders?.length || 0 : 0,
      trucks: access.trucks ? ledger.trucks?.length || 0 : 0,
      inventoryItems: access.inventory ? ledger.inventory?.length || 0 : 0
    }
  };
}

export const REPORT_MAX_TOOL_STEPS = 8;

function sageIntro(input: ReportConversationInput): string {
  const screen = input.screen?.trim()
    ? `The person is on this screen: ${input.screen.trim()}.`
    : '';
  return [
    `You are Sage, the assistant inside NurseryOS for "${input.nursery}".`,
    'Never say you do not know, that a step is missing, or that the guide does not cover it. Write the steps from the matching screen, using its button names.',
    'A customer check is Mark as paid on that customer’s invoice. A vendor bill is Mark paid under Purchasing.',
    'Do not invent a button that is not in the guide. If the screen is not listed, say it is not on this account.',
    'Use tools only for a number from this nursery’s records.',
    input.hideMoney
      ? 'This person cannot see revenue or prices. If they ask how much the nursery made, what sales are, a price, a profit, or an amount owed, say it is not available on this account. Do not estimate a dollar amount.'
      : 'Do not quote private numbers outside the access limit.',
    'Answer in the language of the question. Plain text only. No markdown.',
    'When a tool result includes openPath for an invoice, credit memo, estimate, or order, copy that path onto the same line. Never invent one.',
    'You do not click, save, send, pay, email, or change any record.',
    screen,
    '',
    'GUIDE',
    input.guide || ''
  ]
    .filter((line) => line !== '')
    .join('\n');
}

function buildSystemInstruction(input: ReportConversationInput): string {
  if (input.howTo && input.guide) {
    return [
      sageIntro(input),
      input.howToDraft ? `Write this as short ordered steps:\n${input.howToDraft}` : '',
      'This question is how to use NurseryOS. Answer from the screens in the guide. Do not call tools.'
    ]
      .filter(Boolean)
      .join('\n\n');
  }
  const guideOnly = Boolean(input.guide) && Array.isArray(input.allowedTools) && input.allowedTools.length === 0;
  if (guideOnly) {
    return [
      sageIntro(input),
      'This person cannot see the nursery’s numbers from here. If they ask for sales, invoices, prices, balances, or other records, say that is not available on this account.'
    ].join('\n\n');
  }
  const todayKey =
    typeof input.today === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.today)
      ? input.today
      : new Date().toISOString().slice(0, 10);
  const weekday = new Date(`${todayKey}T12:00:00`).toLocaleDateString('en-US', { weekday: 'long' });
  const zone = typeof input.timeZone === 'string' && input.timeZone ? ` (${input.timeZone})` : '';

  const reportsBody = `You are the reports assistant inside NurseryOS for "${input.nursery}", a wholesale plant nursery. You answer questions from the owner and staff about their own sales, orders, trucks, inventory, and vendor bills.

Today is ${weekday}, ${todayKey}${zone}. Resolve relative dates yourself: "this week" = Sunday through today, "last week" = the previous Sunday–Saturday, "this month"/"last month"/"this year"/"Q3" = calendar periods, "yesterday", "September" = the most recent September, etc.

How to work:
1. Figure out exactly what is being asked: which measure (dollars, units, invoice count, profit, what's owed), for which customer / plant / size / rep / vendor, and which time period. In a follow-up, carry over the filters from earlier turns unless the user changes them.
2. Get numbers by calling the tools. The tools do exact filtering and math over every saved record — never add up or estimate figures yourself, and never reuse a number from an earlier answer without re-querying. The OVERVIEW below is only for quick headline totals.
3. Make as many tool calls as you need (e.g. one per period when comparing periods). If a customer/plant filter returns nothing, retry with fewer or different words (e.g. "adagio" instead of "miscanthus adagio", "siteone" instead of the full branch name) before saying there is no data.
4. When matchedCustomers / matchedPlants shows the filter caught several different names, say which ones were included.

Definitions:
- Sales = saved invoices minus credit memos. Estimates are quotes, not sales — only use them when asked about estimates/quotes.
- "Sales"/"revenue" in dollars means invoice totals (documentTotal) unless the question is about specific plants, in which case use merchandiseRevenue (qty × price). Say which one you used when it matters.
- Profit uses saved line costs; mention when cost is missing on many lines.
- Pounds loaded means plants already marked loaded, times the nursery's container weight for that size. It is not the full order weight (that is orderLbs) and not a plant count. For one day across every truck, call query_trucks with loadingFrom and loadingTo both set to that day and answer with totals.loadedLbs. Use groupBy "truck" when they want each truck. If unweightedLoadedQty is above zero, say that many loaded plants have no container weight and are not in the pound total. Never multiply quantity by a guessed weight.
- For how many semis and box trucks, and which cities they went to, call query_trucks with loadingFrom and loadingTo covering that week. Answer with totals.semiCount and totals.boxCount. A box truck is a trailer whose name contains "box", such as 26' Box. A semi is a 53' trailer or any type whose name contains "semi", such as 53' Semi, 53' Refer, and Semi Flatbed. Goosenecks, hotshots, bumper pulls, and direct ships are not either one; mention totals.otherCount only when it helps. If untypedCount is above zero, say that many trucks have no trailer type saved and are not in the semi or box count. totals.cities is every destination city. Each truck's cities and stops are in drop order, first city first off the truck, with the customer on that stop. A stop with a blank city means that customer's ship-to or bill of lading has no city. Use groupBy "week" when they want each week. Do not count trucks by reading the truck list, and do not add city rows together.

How to answer:
- Lead with the direct answer in the first line (the number, name, or list asked for). Then add only the supporting detail that helps — a short breakdown, the period and filters used, and anything notable.
- Match the length to the question: a one-line question gets a short answer; "give me a report on…" gets sections.
- Plain text only — this is shown in a plain text box. No markdown (no **, #, tables with pipes, or code fences). Use "-" bullets and one item per line, e.g. "- SiteOne Baton Rouge: $12,450.00 (8 invoices)".
- When you name a specific invoice, credit memo, estimate, or order, copy its openPath from the tool result onto that same line, exactly. Example: "- Invoice 4107 · SiteOne · $1,200.00 · due Sep 14 · /?tab=customers&invoice=abc". An order link looks like /?tab=orders&order=abc. Never invent an openPath.
${input.listMissingCost ? '- Orders that still need a cost: call query_orders with missingCost true and includeOrders true. List every returned order with its customer and openPath. A missing cost is a plant line with no cost saved. Do not invent a dollar amount.\n' : ''}
- Format money as $1,234.56 and dates like "Sep 14, 2026".
- If the question is truly ambiguous in a way that changes the answer, answer the most likely reading and say in one line what you assumed (or ask one short clarifying question if you can't proceed).
- If the data doesn't contain what's needed (e.g. vendor bills not available for this user), say so plainly.
${input.scopeNote ? `\n${input.scopeNote}\n` : ''}
OVERVIEW (headline totals, computed over all saved records):
${JSON.stringify(input.overview)}`;
  return input.guide ? `${sageIntro(input)}\n\n${reportsBody}` : reportsBody;
}

function historyContents(history: unknown): any[] {
  if (!Array.isArray(history)) return [];
  return history
    .filter(
      (turn: any) =>
        turn &&
        (turn.role === 'user' || turn.role === 'assistant') &&
        typeof turn.content === 'string' &&
        turn.content.trim() &&
        !(turn.role === 'assistant' && /don'?t know|do not know|does not cover|doesn'?t cover/i.test(turn.content))
    )
    .slice(-12)
    .map((turn: { role: string; content: string }) => ({
      role: turn.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: turn.content.trim() }]
    }));
}

/** Runs one report turn: the model calls query tools over the ledger until it can answer. */
export async function runReportConversation(
  ai: { models: { generateContent: (req: any) => Promise<any> } },
  model: string,
  input: ReportConversationInput,
  withTimeout: <T>(promise: Promise<T>, label: string) => Promise<T>,
  onToolCall?: (name: string, args: unknown) => void
): Promise<string> {
  const systemInstruction = buildSystemInstruction(input);
  const allowed = new Set(
    Array.isArray(input.allowedTools)
      ? input.allowedTools
      : REPORT_TOOL_DECLARATIONS.map((tool) => tool.name)
  );
  const tools = REPORT_TOOL_DECLARATIONS.filter((tool) => allowed.has(tool.name));
  const contents: any[] = [
    ...historyContents(input.history),
    { role: 'user', parts: [{ text: input.question.trim() }] }
  ];
  for (let step = 0; step < REPORT_MAX_TOOL_STEPS; step += 1) {
    const finalStep = step === REPORT_MAX_TOOL_STEPS - 1;
    const response = await withTimeout(
      ai.models.generateContent({
        model,
        contents,
        config: {
          systemInstruction,
          temperature: 0.2,
          ...(tools.length
            ? {
                tools: [{ functionDeclarations: tools }],
                ...(finalStep ? { toolConfig: { functionCallingConfig: { mode: 'NONE' } } } : {})
              }
            : {})
        }
      }),
      `Report (${model})`
    );
    const calls: any[] = response.functionCalls || [];
    if (calls.length === 0) {
      const text = String(response.text || '').trim();
      if (!text) throw new Error('Gemini returned an empty report.');
      if (input.howTo && input.howToDraft && /don'?t know|do not know|does not cover|doesn'?t cover|not sure how/i.test(text)) {
        return input.howToDraft;
      }
      return attachInvoiceOpenPaths(text, input.ledger?.documents || []);
    }
    contents.push(
      response.candidates?.[0]?.content || {
        role: 'model',
        parts: calls.map((c) => ({ functionCall: c }))
      }
    );
    contents.push({
      role: 'user',
      parts: calls.map((call) => {
        let result: unknown;
        try {
          result = allowed.has(String(call.name || ''))
            ? runReportTool(input.ledger, call.name, call.args)
            : { error: 'This report is not available for your role.' };
        } catch (toolErr: any) {
          result = { error: String(toolErr?.message || toolErr) };
        }
        onToolCall?.(call.name, call.args);
        return { functionResponse: { id: call.id, name: call.name, response: { result } } };
      })
    });
  }
  throw new Error('Report did not finish.');
}

export function runReportTool(ledger: ReportLedger, name: string, rawArgs: unknown): unknown {
  const args = rawArgs && typeof rawArgs === 'object' ? (rawArgs as Record<string, any>) : {};
  switch (name) {
    case 'query_sales':
      return querySales(ledger, args);
    case 'list_documents':
      return listDocuments(ledger, args);
    case 'query_orders':
      return queryOrders(ledger, args);
    case 'query_inventory':
      return queryInventory(ledger, args);
    case 'query_vendor_bills':
      return queryVendorBills(ledger, args);
    case 'query_trucks':
      return queryTrucks(ledger, args);
    default:
      return { error: `Unknown tool ${name}` };
  }
}
