import {
  collection,
  doc,
  deleteDoc,
  getDocs,
  onSnapshot,
  orderBy,
  query,
  setDoc,
  updateDoc,
  writeBatch
} from 'firebase/firestore';
import { db } from '../firebase';
import { Customer } from '../types';
import { parseCcEmails } from './email';

let activeTenantId: string | null = null;

export function setCustomersTenant(tenantId: string | null) {
  activeTenantId = tenantId;
}

function requireTenantId(): string {
  if (!activeTenantId) {
    throw new Error('No active nursery selected.');
  }
  return activeTenantId;
}

function customersCol(tenantId: string) {
  return collection(db, 'tenants', tenantId, 'customers');
}

function customerDoc(tenantId: string, id: string) {
  return doc(db, 'tenants', tenantId, 'customers', id);
}

function ordersCol(tenantId: string) {
  return collection(db, 'tenants', tenantId, 'orders');
}

function documentsCol(tenantId: string) {
  return collection(db, 'tenants', tenantId, 'documents');
}

function sanitizeForFirestore<T>(data: T): T {
  if (Array.isArray(data)) {
    return data.map((item) => sanitizeForFirestore(item)) as T;
  }
  if (data && typeof data === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
      if (value === undefined) continue;
      result[key] = sanitizeForFirestore(value);
    }
    return result as T;
  }
  return data;
}

function normalizeCustomerName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, ' ');
}

const PAY_OR_BILL = String.raw`(?:bill(?:ing)?|pay)(?:\s*[-–]?\s*to)?`;
const SHIP_LABEL = String.raw`ship(?:ping)?(?:\s*[-–]?\s*to)?`;

/**
 * Contact-list exports often put both addresses in one cell:
 * "Bill: 123 Main St | Ship: 456 Oak Ave" or "Pay to: … | Ship to: …"
 */
export function splitCombinedBillShipAddress(
  raw: string
): { billingAddress: string; shippingAddress: string } | null {
  const text = String(raw || '').trim();
  if (!text) return null;

  const labeled =
    new RegExp(
      String.raw`^\s*${PAY_OR_BILL}\s*:\s*(.+?)\s*(?:\||\s{2,}|\s+-\s+|\n+)\s*${SHIP_LABEL}\s*:\s*(.+)\s*$`,
      'i'
    ).exec(text) ||
    new RegExp(
      String.raw`^\s*${PAY_OR_BILL}\s*:\s*(.+?)\s+${SHIP_LABEL}\s*:\s*(.+)\s*$`,
      'i'
    ).exec(text);

  if (!labeled) return null;

  const billingAddress = labeled[1].trim().replace(/\s+/g, ' ');
  const shippingAddress = labeled[2].trim().replace(/\s+/g, ' ');
  if (!billingAddress && !shippingAddress) return null;
  return {
    billingAddress: billingAddress || shippingAddress,
    shippingAddress: shippingAddress || billingAddress
  };
}

/** A note that is only a Bill/Pay and Ship address, not something the nursery typed. */
export function addressFromCustomerNote(raw: string): {
  isAddressNote: boolean;
  billingAddress?: string;
  shippingAddress?: string;
} {
  const text = String(raw || '').trim();
  if (!text) return { isAddressNote: false };
  const split = splitCombinedBillShipAddress(text);
  if (split) {
    return {
      isAddressNote: true,
      billingAddress: split.billingAddress || undefined,
      shippingAddress: split.shippingAddress || undefined
    };
  }
  const onlyBill = new RegExp(String.raw`^\s*${PAY_OR_BILL}\s*:\s*(.*)\s*$`, 'i').exec(text);
  if (onlyBill) {
    const billingAddress = onlyBill[1].trim().replace(/\s+/g, ' ');
    return { isAddressNote: true, billingAddress: billingAddress || undefined };
  }
  const onlyShip = new RegExp(String.raw`^\s*${SHIP_LABEL}\s*:\s*(.*)\s*$`, 'i').exec(text);
  if (onlyShip) {
    const shippingAddress = onlyShip[1].trim().replace(/\s+/g, ' ');
    return { isAddressNote: true, shippingAddress: shippingAddress || undefined };
  }
  if (
    new RegExp(
      String.raw`^\s*${PAY_OR_BILL}\s*:\s*.*(?:\||\n)\s*${SHIP_LABEL}\s*:\s*.*$`,
      'i'
    ).test(text)
  ) {
    return { isAddressNote: true };
  }
  return { isAddressNote: false };
}

function resolveImportedAddresses(input: {
  billCell?: string;
  shipCell?: string;
  addressCell?: string;
  hasBillColumn?: boolean;
  hasShipColumn?: boolean;
}): { billingAddress?: string; shippingAddress?: string } {
  const billCell = (input.billCell || '').trim();
  const shipCell = (input.shipCell || '').trim();
  const addressCell = (input.addressCell || '').trim();

  const fromBill = splitCombinedBillShipAddress(billCell);
  const fromShip = splitCombinedBillShipAddress(shipCell);
  const fromAddress = splitCombinedBillShipAddress(addressCell);

  let billingAddress =
    fromBill?.billingAddress ||
    fromShip?.billingAddress ||
    fromAddress?.billingAddress ||
    '';
  let shippingAddress =
    fromBill?.shippingAddress ||
    fromShip?.shippingAddress ||
    fromAddress?.shippingAddress ||
    '';

  if (!fromBill && billCell) billingAddress = billingAddress || billCell;
  if (!fromShip && shipCell) shippingAddress = shippingAddress || shipCell;

  if (!fromAddress && addressCell) {
    if (!billingAddress) billingAddress = addressCell;
    if (!shippingAddress && !input.hasShipColumn) shippingAddress = addressCell;
  }

  // One unlabeled address can fill both. A blank Ship To or Pay To stays blank.
  if (
    !input.hasShipColumn &&
    !shippingAddress &&
    billingAddress &&
    !fromBill &&
    !fromShip &&
    !fromAddress
  ) {
    shippingAddress = billingAddress;
  }
  if (
    !input.hasBillColumn &&
    !billingAddress &&
    shippingAddress &&
    !fromBill &&
    !fromShip &&
    !fromAddress
  ) {
    billingAddress = shippingAddress;
  }

  return {
    billingAddress: billingAddress || undefined,
    shippingAddress: shippingAddress || undefined
  };
}

/** Split Bill:|Ship: blobs already stored on customer address fields. */
export function withSplitCustomerAddresses<T extends Partial<Customer>>(customer: T): T {
  const candidates = [
    customer.billingAddress,
    customer.shippingAddress,
    customer.receiverAddress
  ];
  for (const raw of candidates) {
    if (!raw) continue;
    const split = splitCombinedBillShipAddress(raw);
    if (!split) continue;
    return {
      ...customer,
      billingAddress: split.billingAddress,
      shippingAddress: split.shippingAddress,
      receiverAddress: split.shippingAddress
    };
  }
  return customer;
}

export async function repairCombinedCustomerAddresses(): Promise<number> {
  const tenantId = requireTenantId();
  const snap = await getDocs(customersCol(tenantId));
  let repaired = 0;

  for (const docSnap of snap.docs) {
    const data = docSnap.data() as Customer;
    const beforeBill = data.billingAddress || '';
    const beforeShip = data.shippingAddress || data.receiverAddress || '';
    const beforeNotes = data.notes || '';
    const next = withSplitCustomerAddresses({ ...data, id: docSnap.id });
    const fromNote = addressFromCustomerNote(beforeNotes);
    if (fromNote.isAddressNote) {
      if (!next.billingAddress && fromNote.billingAddress) next.billingAddress = fromNote.billingAddress;
      if (!next.shippingAddress && fromNote.shippingAddress) {
        next.shippingAddress = fromNote.shippingAddress;
        next.receiverAddress = fromNote.shippingAddress;
      }
      next.notes = '';
    }
    if (
      (next.billingAddress || '') === beforeBill &&
      (next.shippingAddress || next.receiverAddress || '') === beforeShip &&
      (next.notes || '') === beforeNotes
    ) {
      continue;
    }
    await updateCustomer(next as Customer);
    repaired += 1;
  }

  return repaired;
}

function customerCompletenessScore(customer: Customer): number {
  let score = 0;
  if (customer.contactEmail) score += 3;
  if (customer.phone) score += 2;
  if (customer.billingName) score += 1;
  if (customer.billingAddress) score += 2;
  if (customer.shippingName) score += 1;
  if (customer.shippingAddress || customer.receiverAddress) score += 2;
  if (customer.pointOfContact) score += 1;
  if (customer.paymentTerms) score += 1;
  if (customer.notes) score += 1;
  return score;
}

function pickKeeper(group: Customer[]): Customer {
  return [...group].sort((a, b) => {
    const scoreDiff = customerCompletenessScore(b) - customerCompletenessScore(a);
    if (scoreDiff !== 0) return scoreDiff;
    return (a.createdAt || '').localeCompare(b.createdAt || '');
  })[0];
}

function mergeEmailCc(a?: string, b?: string, primaryEmail?: string): string | undefined {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of [a, b]) {
    const { cc } = parseCcEmails(raw, primaryEmail);
    for (const email of cc) {
      const key = email.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(email);
    }
  }
  return out.length ? out.join(', ') : undefined;
}

function mergeScalarField(
  keeper: Customer,
  other: Customer,
  field: keyof Customer,
  label: string,
  conflicts: string[]
): string | undefined {
  const a = String(keeper[field] || '').trim();
  const b = String(other[field] || '').trim();
  if (a && b && a !== b) {
    conflicts.push(`${label}: kept "${a}" (also had "${b}" on ${other.name})`);
  }
  return a || b || undefined;
}

/** Build merged customer profile — keeper id wins; fills blanks from other; conflicts go to notes. */
export function buildMergedCustomer(keeper: Customer, other: Customer): Customer {
  const conflicts: string[] = [];
  const contactEmail = mergeScalarField(keeper, other, 'contactEmail', 'Email', conflicts);
  const phone = mergeScalarField(keeper, other, 'phone', 'Phone', conflicts);
  const billingName = mergeScalarField(keeper, other, 'billingName', 'Bill-to name', conflicts);
  const billingAddress = mergeScalarField(keeper, other, 'billingAddress', 'Bill-to address', conflicts);
  const shippingName = mergeScalarField(keeper, other, 'shippingName', 'Ship-to name', conflicts);
  const shippingAddress =
    mergeScalarField(keeper, other, 'shippingAddress', 'Ship-to address', conflicts) ||
    mergeScalarField(keeper, other, 'receiverAddress', 'Ship-to address', conflicts);
  const pointOfContact = mergeScalarField(keeper, other, 'pointOfContact', 'Contact', conflicts);
  const paymentTerms = mergeScalarField(keeper, other, 'paymentTerms', 'Payment terms', conflicts);

  const noteParts: string[] = [];
  if (keeper.notes?.trim()) noteParts.push(keeper.notes.trim());
  if (other.notes?.trim() && other.notes.trim() !== keeper.notes?.trim()) {
    noteParts.push(`[${other.name}] ${other.notes.trim()}`);
  }
  if (conflicts.length) {
    noteParts.push(`Merged from ${other.name}:\n${conflicts.map((c) => `• ${c}`).join('\n')}`);
  }

  return {
    ...keeper,
    name: keeper.name.trim() || other.name.trim(),
    contactEmail,
    contactEmailCc: mergeEmailCc(keeper.contactEmailCc, other.contactEmailCc, contactEmail),
    phone,
    billingName,
    billingAddress,
    shippingName,
    shippingAddress,
    receiverAddress: undefined,
    pointOfContact,
    paymentTerms,
    notes: noteParts.length ? noteParts.join('\n\n') : undefined,
    createdAt:
      [keeper.createdAt, other.createdAt].filter(Boolean).sort()[0] || keeper.createdAt,
    updatedAt: new Date().toISOString()
  };
}

/**
 * Merge `mergeId` into `keeperId`: combine profiles, re-link orders/documents, delete the extra record.
 */
export async function mergeCustomers(params: {
  keeperId: string;
  mergeId: string;
}): Promise<{
  remappedOrders: number;
  remappedDocuments: number;
  mergedCustomer: Customer;
}> {
  const tenantId = requireTenantId();
  if (params.keeperId === params.mergeId) {
    throw new Error('Pick two different customers to merge.');
  }

  const keeperSnap = await getDocs(customersCol(tenantId));
  const customers: Customer[] = keeperSnap.docs.map((snap) => ({
    id: snap.id,
    ...(snap.data() as Omit<Customer, 'id'>)
  }));
  const keeper = customers.find((c) => c.id === params.keeperId);
  const other = customers.find((c) => c.id === params.mergeId);
  if (!keeper || !other) {
    throw new Error('Customer not found.');
  }

  const merged = buildMergedCustomer(keeper, other);
  const mergedName = merged.name;
  const otherNameNorm = normalizeCustomerName(other.name);

  let remappedOrders = 0;
  const ordersSnap = await getDocs(ordersCol(tenantId));
  for (const orderSnap of ordersSnap.docs) {
    const data = orderSnap.data() as {
      customerId?: string;
      customerName?: string;
    };
    const byId = data.customerId === params.mergeId;
    const byName =
      !data.customerId &&
      otherNameNorm &&
      normalizeCustomerName(data.customerName || '') === otherNameNorm;
    if (!byId && !byName) continue;
    await updateDoc(orderSnap.ref, {
      customerId: params.keeperId,
      customerName: mergedName,
      updatedAt: new Date().toISOString()
    });
    remappedOrders += 1;
  }

  let remappedDocuments = 0;
  const docsSnap = await getDocs(documentsCol(tenantId));
  for (const docSnap of docsSnap.docs) {
    const data = docSnap.data() as { customerId?: string; customerName?: string };
    if (data.customerId !== params.mergeId) continue;
    await updateDoc(docSnap.ref, {
      customerId: params.keeperId,
      customerName: mergedName,
      updatedAt: new Date().toISOString()
    });
    remappedDocuments += 1;
  }

  await updateCustomer(merged);
  await deleteDoc(customerDoc(tenantId, params.mergeId));

  return { remappedOrders, remappedDocuments, mergedCustomer: merged };
}

export function subscribeToCustomers(callback: (customers: Customer[]) => void) {
  if (!activeTenantId) {
    callback([]);
    return () => {};
  }

  const tenantId = activeTenantId;
  const q = query(customersCol(tenantId), orderBy('name', 'asc'));
  return onSnapshot(
    q,
    (snapshot) => {
      const customers: Customer[] = [];
      snapshot.forEach((docSnap) => {
        customers.push({ id: docSnap.id, ...(docSnap.data() as Omit<Customer, 'id'>) });
      });
      callback(customers);
    },
    (error) => {
      console.error('Error subscribing to customers:', error);
      callback([]);
    }
  );
}

export async function addCustomer(customer: Omit<Customer, 'id' | 'createdAt' | 'updatedAt'>): Promise<string> {
  const tenantId = requireTenantId();
  const id = `cust-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const now = new Date().toISOString();
  const full: Customer = {
    ...customer,
    id,
    createdAt: now,
    updatedAt: now
  };
  await setDoc(customerDoc(tenantId, id), sanitizeForFirestore(full));
  return id;
}

export async function updateCustomer(customer: Customer): Promise<void> {
  const tenantId = requireTenantId();
  const { id, ...rest } = customer;
  await updateDoc(
    customerDoc(tenantId, id),
    sanitizeForFirestore({
      ...rest,
      updatedAt: new Date().toISOString()
    })
  );
}

export async function deleteAllCustomers(): Promise<number> {
  const tenantId = requireTenantId();
  const snapshot = await getDocs(customersCol(tenantId));
  if (snapshot.empty) return 0;

  let deleted = 0;
  let batch = writeBatch(db);
  let ops = 0;

  for (const docSnap of snapshot.docs) {
    batch.delete(docSnap.ref);
    ops += 1;
    deleted += 1;
    if (ops >= 500) {
      await batch.commit();
      batch = writeBatch(db);
      ops = 0;
    }
  }

  if (ops > 0) await batch.commit();
  return deleted;
}

/** Count how many customer names appear more than once. */
export function countDuplicateCustomerNames(customers: Customer[]): number {
  const counts = new Map<string, number>();
  for (const customer of customers) {
    const key = normalizeCustomerName(customer.name || '');
    if (!key) continue;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  let extras = 0;
  for (const count of counts.values()) {
    if (count > 1) extras += count - 1;
  }
  return extras;
}

/**
 * Keep one customer per normalized name (preferring the most complete record),
 * delete extras, and re-point orders/documents that used a removed id.
 */
export async function deduplicateCustomersByName(): Promise<{
  duplicateGroups: number;
  removed: number;
  remappedOrders: number;
  remappedDocuments: number;
}> {
  const tenantId = requireTenantId();
  const snapshot = await getDocs(customersCol(tenantId));
  const customers: Customer[] = snapshot.docs.map((snap) => ({
    id: snap.id,
    ...(snap.data() as Omit<Customer, 'id'>)
  }));

  const groups = new Map<string, Customer[]>();
  for (const customer of customers) {
    const key = normalizeCustomerName(customer.name || '');
    if (!key) continue;
    const list = groups.get(key) || [];
    list.push(customer);
    groups.set(key, list);
  }

  const idRemap = new Map<string, string>();
  const toDelete: string[] = [];
  let duplicateGroups = 0;

  for (const group of groups.values()) {
    if (group.length < 2) continue;
    duplicateGroups += 1;
    const keeper = pickKeeper(group);
    for (const customer of group) {
      if (customer.id === keeper.id) continue;
      idRemap.set(customer.id, keeper.id);
      toDelete.push(customer.id);
    }
  }

  if (toDelete.length === 0) {
    return { duplicateGroups: 0, removed: 0, remappedOrders: 0, remappedDocuments: 0 };
  }

  let remappedOrders = 0;
  const ordersSnap = await getDocs(ordersCol(tenantId));
  for (const orderSnap of ordersSnap.docs) {
    const data = orderSnap.data() as { customerId?: string; customerName?: string };
    const nextId = data.customerId ? idRemap.get(data.customerId) : undefined;
    if (!nextId) continue;
    await updateDoc(orderSnap.ref, {
      customerId: nextId,
      updatedAt: new Date().toISOString()
    });
    remappedOrders += 1;
  }

  let remappedDocuments = 0;
  const docsSnap = await getDocs(documentsCol(tenantId));
  for (const docSnap of docsSnap.docs) {
    const data = docSnap.data() as { customerId?: string };
    const nextId = data.customerId ? idRemap.get(data.customerId) : undefined;
    if (!nextId) continue;
    await updateDoc(docSnap.ref, {
      customerId: nextId,
      updatedAt: new Date().toISOString()
    });
    remappedDocuments += 1;
  }

  let removed = 0;
  let batch = writeBatch(db);
  let ops = 0;
  for (const id of toDelete) {
    batch.delete(customerDoc(tenantId, id));
    ops += 1;
    removed += 1;
    if (ops >= 450) {
      await batch.commit();
      batch = writeBatch(db);
      ops = 0;
    }
  }
  if (ops > 0) await batch.commit();

  return { duplicateGroups, removed, remappedOrders, remappedDocuments };
}

function customerHeader(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, ' ');
}

function customerNameScore(header: string): number {
  if (!header || /type|tax|balance|status/.test(header)) return 0;
  if (header.includes('first name') || header.includes('last name') || header.includes('full name')) return 1;
  if (header.includes('company')) return 3;
  if (header === 'name' || header === 'customer' || header === 'customer name' || header === 'client') return 4;
  if (header.includes('display name')) return 5;
  if (header.includes('customer') || header.includes('client') || header === 'business' || header === 'name') {
    return 2;
  }
  return 0;
}

function emailScore(header: string): number {
  if (!header || header.includes('fax')) return 0;
  if (header === 'email' || header === 'e-mail' || header.includes('main email')) return 4;
  if (header.includes('email') || header.includes('e-mail')) return 3;
  return 0;
}

function phoneScore(header: string): number {
  if (!header || header.includes('fax') || header.includes('alt') || header.includes('secondary')) return 0;
  if (header.includes('main phone') || header.includes('primary phone')) return 5;
  if (header === 'phone' || header === 'phone numbers' || header === 'telephone') return 4;
  if (header.includes('phone') || header.includes('mobile') || header.includes('cell')) return 3;
  return 0;
}

function notesScore(header: string): number {
  if (!header) return 0;
  if (header === 'notes' || header === 'note' || header === 'memo' || header === 'comment') return 3;
  if (header.includes('note') || header.includes('memo') || header.includes('comment')) return 2;
  return 0;
}

function pickHeader(headers: string[], score: (header: string) => number): number {
  let bestIdx = -1;
  let best = 0;
  headers.forEach((header, index) => {
    const value = score(header);
    if (value > best) {
      best = value;
      bestIdx = index;
    }
  });
  return bestIdx;
}

function isNumberedAddressHeader(header: string, kind: 'bill' | 'ship'): boolean {
  if (kind === 'bill') {
    return /^(?:bill(?:ing)?|pay)(?:\s*(?:to|address|addr))?(?:\s*line)?\s*\d+$/.test(header);
  }
  return /^ship(?:ping)?(?:\s*(?:to|address|addr))?(?:\s*line)?\s*\d+$/.test(header);
}

function numberedAddressColumns(headers: string[], kind: 'bill' | 'ship'): number[] {
  return headers
    .map((header, index) => ({ header, index }))
    .filter((entry) => isNumberedAddressHeader(entry.header, kind))
    .sort((a, b) => {
      const aNum = Number(a.header.match(/(\d+)\s*$/)?.[1] || 0);
      const bNum = Number(b.header.match(/(\d+)\s*$/)?.[1] || 0);
      return aNum - bNum;
    })
    .map((entry) => entry.index);
}

function addressColumn(headers: string[], aliases: string[], skip: (header: string) => boolean): number {
  let bestIdx = -1;
  let bestLen = -1;
  headers.forEach((header, index) => {
    if (!header || skip(header)) return;
    for (const alias of aliases) {
      if (!(header === alias || header.includes(alias))) continue;
      if (alias.length > bestLen) {
        bestIdx = index;
        bestLen = alias.length;
      }
    }
  });
  return bestIdx;
}

function tableCell(cols: string[], index: number): string {
  if (index < 0) return '';
  return String(cols[index] || '').trim();
}

function joinAddressLines(lines: string[]): string {
  return lines.map((line) => line.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');
}

function composeStreetAddress(parts: {
  lines: string[];
  city?: string;
  state?: string;
  zip?: string;
  country?: string;
}): string {
  const cityLine = [parts.city, [parts.state, parts.zip].filter(Boolean).join(' ')]
    .filter(Boolean)
    .join(', ');
  const country =
    parts.country && !/^united states(?: of america)?$/i.test(parts.country) ? parts.country : '';
  return joinAddressLines([...parts.lines, cityLine, country]);
}

function firstAddress(parts: {
  numbered: string[];
  single: string;
  street: string;
  city: string;
  state: string;
  zip: string;
  country: string;
}): string {
  const numbered = parts.numbered.map((line) => line.trim()).filter(Boolean);
  if (numbered.length) return joinAddressLines(numbered);
  const single = parts.single.trim();
  if (single) {
    const extra = composeStreetAddress({
      lines: [],
      city: parts.city,
      state: parts.state,
      zip: parts.zip,
      country: parts.country
    });
    if (extra && parts.city && !single.toLowerCase().includes(parts.city.toLowerCase())) {
      return joinAddressLines([single, extra]);
    }
    return single;
  }
  return composeStreetAddress({
    lines: [parts.street],
    city: parts.city,
    state: parts.state,
    zip: parts.zip,
    country: parts.country
  });
}

function readableCustomerName(name: string): boolean {
  const text = name.replace(/\u0000/g, '').trim();
  if (text.length < 2 || text.length > 180) return false;
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFD]/.test(text)) return false;
  return (text.match(/[A-Za-z]/g) || []).length >= 2;
}

export function parseCustomerTable(
  rows: string[][]
): Array<Omit<Customer, 'id' | 'createdAt' | 'updatedAt'>> {
  if (rows.length === 0) return [];

  const normalized = rows.map((row) => row.map((cell) => String(cell ?? '')));
  const headerRowIdx = normalized.findIndex((row) => {
    const headers = row.map(customerHeader);
    const hasName = pickHeader(headers, customerNameScore) >= 0;
    const hasContact = pickHeader(headers, emailScore) >= 0 || pickHeader(headers, phoneScore) >= 0;
    const hasAddress = headers.some((header) =>
      /ship|pay|bill|address|street|city/.test(header)
    );
    return hasName && (hasContact || hasAddress);
  });

  const dataStartIdx = headerRowIdx >= 0 ? headerRowIdx + 1 : 0;
  const headers = (headerRowIdx >= 0 ? normalized[headerRowIdx] : normalized[0]).map(customerHeader);
  const nameIdx = pickHeader(headers, customerNameScore);
  const emailIdx = pickHeader(headers, emailScore);
  const phoneIdx = pickHeader(headers, phoneScore);
  const notesIdx = pickHeader(headers, notesScore);
  const billNameIdx = addressColumn(headers, ['bill to name', 'billing name', 'bill name'], () => false);
  const shipNameIdx = addressColumn(headers, ['ship to name', 'shipping name', 'ship name'], () => false);
  const skipNumbered = (header: string) =>
    isNumberedAddressHeader(header, 'bill') || isNumberedAddressHeader(header, 'ship');
  const billIdx = addressColumn(
    headers,
    [
      'pay to address',
      'pay-to address',
      'bill to address',
      'billing address',
      'bill address',
      'bill-to address',
      'billto address',
      'billing addr',
      'pay to',
      'pay-to',
      'payto',
      'bill to',
      'bill-to',
      'billto'
    ],
    skipNumbered
  );
  const shipIdx = addressColumn(
    headers,
    [
      'ship to address',
      'shipping address',
      'ship address',
      'ship-to address',
      'shipto address',
      'shipping addr',
      'deliver to',
      'delivery address',
      'ship to',
      'ship-to',
      'shipto'
    ],
    skipNumbered
  );
  const billLineIdxs = numberedAddressColumns(headers, 'bill');
  const shipLineIdxs = numberedAddressColumns(headers, 'ship');
  const billStreetIdx = addressColumn(
    headers,
    ['billing street', 'bill street', 'billing address 1', 'billing address1'],
    skipNumbered
  );
  const shipStreetIdx = addressColumn(
    headers,
    ['shipping street', 'ship street', 'shipping address 1', 'shipping address1'],
    skipNumbered
  );
  const streetIdx = addressColumn(headers, ['street address', 'street'], (header) =>
    header.includes('bill') || header.includes('ship') || header.includes('pay')
  );
  const billCityIdx = addressColumn(headers, ['billing city', 'bill city'], () => false);
  const shipCityIdx = addressColumn(headers, ['shipping city', 'ship city'], () => false);
  const cityIdx = headers.findIndex((header) => header === 'city');
  const billStateIdx = addressColumn(headers, ['billing state', 'bill state', 'billing province'], () => false);
  const shipStateIdx = addressColumn(headers, ['shipping state', 'ship state', 'shipping province'], () => false);
  const stateIdx = headers.findIndex((header) => header === 'state' || header === 'state/province');
  const billZipIdx = addressColumn(headers, ['billing zip', 'billing postal', 'bill zip', 'bill postal'], () => false);
  const shipZipIdx = addressColumn(
    headers,
    ['shipping zip', 'shipping postal', 'ship zip', 'ship postal'],
    () => false
  );
  const zipIdx = headers.findIndex(
    (header) => header === 'zip' || header === 'zip code' || header === 'postal code' || header === 'postal'
  );
  const billCountryIdx = addressColumn(headers, ['billing country', 'bill country'], () => false);
  const shipCountryIdx = addressColumn(headers, ['shipping country', 'ship country'], () => false);
  const countryIdx = headers.findIndex((header) => header === 'country');
  const activeIdx = headers.findIndex((header) => header === 'active status' || header === 'active');
  let addressIdx = addressColumn(headers, ['full address', 'complete address', 'address'], (header) =>
    header.includes('email') ||
    header.includes('e-mail') ||
    header.includes('mail') ||
    header.includes('bill') ||
    header.includes('ship') ||
    header.includes('pay') ||
    header.includes('street')
  );
  if (addressIdx === billIdx || addressIdx === shipIdx) addressIdx = -1;

  const resolvedNameIdx = nameIdx >= 0 ? nameIdx : 0;
  const hasExplicitBill =
    billIdx >= 0 ||
    billLineIdxs.length > 0 ||
    billStreetIdx >= 0 ||
    billCityIdx >= 0 ||
    billStateIdx >= 0 ||
    billZipIdx >= 0;
  const hasExplicitShip =
    shipIdx >= 0 ||
    shipLineIdxs.length > 0 ||
    shipStreetIdx >= 0 ||
    shipCityIdx >= 0 ||
    shipStateIdx >= 0 ||
    shipZipIdx >= 0;

  const parsed = normalized
    .slice(dataStartIdx)
    .map((cols) => {
      const active = tableCell(cols, activeIdx).toLowerCase();
      if (active === 'inactive' || active === 'no' || active === 'false' || active === '0') return null;

      const name = tableCell(cols, resolvedNameIdx);
      const email = tableCell(cols, emailIdx);
      const phone = tableCell(cols, phoneIdx);
      const rawNotes = tableCell(cols, notesIdx);
      const fromNote = addressFromCustomerNote(rawNotes);
      const useGenericBillParts = billIdx < 0 && billLineIdxs.length === 0 && billStreetIdx < 0;
      const billCell = firstAddress({
        numbered: billLineIdxs.map((index) => tableCell(cols, index)),
        single: tableCell(cols, billIdx),
        street:
          tableCell(cols, billStreetIdx) || (useGenericBillParts ? tableCell(cols, streetIdx) : ''),
        city: tableCell(cols, billCityIdx) || (useGenericBillParts ? tableCell(cols, cityIdx) : ''),
        state: tableCell(cols, billStateIdx) || (useGenericBillParts ? tableCell(cols, stateIdx) : ''),
        zip: tableCell(cols, billZipIdx) || (useGenericBillParts ? tableCell(cols, zipIdx) : ''),
        country:
          tableCell(cols, billCountryIdx) || (useGenericBillParts ? tableCell(cols, countryIdx) : '')
      });
      const shipCell = firstAddress({
        numbered: shipLineIdxs.map((index) => tableCell(cols, index)),
        single: tableCell(cols, shipIdx),
        street: tableCell(cols, shipStreetIdx),
        city: tableCell(cols, shipCityIdx),
        state: tableCell(cols, shipStateIdx),
        zip: tableCell(cols, shipZipIdx),
        country: tableCell(cols, shipCountryIdx)
      });
      const addresses = resolveImportedAddresses({
        billCell: billCell || fromNote.billingAddress || '',
        shipCell: shipCell || fromNote.shippingAddress || '',
        addressCell: tableCell(cols, addressIdx),
        hasBillColumn:
          hasExplicitBill || streetIdx >= 0 || cityIdx >= 0 || Boolean(fromNote.billingAddress),
        hasShipColumn: hasExplicitShip || Boolean(fromNote.shippingAddress)
      });

      return withSplitCustomerAddresses({
        name,
        contactEmail: email || undefined,
        phone: phone || undefined,
        billingName: tableCell(cols, billNameIdx) || undefined,
        billingAddress: addresses.billingAddress,
        shippingName: tableCell(cols, shipNameIdx) || undefined,
        shippingAddress: addresses.shippingAddress,
        receiverAddress: addresses.shippingAddress,
        notes: fromNote.isAddressNote ? undefined : rawNotes || undefined
      });
    })
    .filter((row): row is NonNullable<typeof row> => {
      if (!row?.name || !readableCustomerName(row.name)) return false;
      const lower = row.name.toLowerCase();
      if (lower.includes('customer contact list')) return false;
      if (/^(monday|tuesday|wednesday|thursday|friday|saturday|sunday),/.test(lower)) return false;
      if (lower === 'total' || lower === 'all dates' || lower === 'customer') return false;
      return true;
    });

  const names = new Set(parsed.map((row) => row.name.trim().toLowerCase()));
  return parsed.filter((row) => {
    const parent = row.name.split(':')[0]?.trim().toLowerCase();
    if (!parent || parent === row.name.trim().toLowerCase()) return true;
    return !names.has(parent);
  });
}

export function parseCsvCustomers(text: string): Array<Omit<Customer, 'id' | 'createdAt' | 'updatedAt'>> {
  return parseCustomerTable(parseCsvRows(text.replace(/^\uFEFF/, '')));
}

function isExcelUpload(bytes: Uint8Array, fileName: string): boolean {
  const name = fileName.toLowerCase();
  if (name.endsWith('.xlsx') || name.endsWith('.xls')) return true;
  return (
    (bytes[0] === 0x50 && bytes[1] === 0x4b) ||
    (bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0)
  );
}

function decodeSpreadsheetText(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes);
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes);
  }
  const sample = bytes.subarray(0, Math.min(bytes.length, 240));
  let nulls = 0;
  for (const byte of sample) if (byte === 0) nulls += 1;
  if (sample.length > 20 && nulls / sample.length > 0.2) {
    return new TextDecoder('utf-16le').decode(bytes);
  }
  return new TextDecoder('utf-8').decode(bytes);
}

/** QuickBooks customer exports are often Excel, or a CSV saved as UTF-16. */
export async function parseCustomerUpload(
  buffer: ArrayBuffer,
  fileName = ''
): Promise<Array<Omit<Customer, 'id' | 'createdAt' | 'updatedAt'>>> {
  const bytes = new Uint8Array(buffer);
  if (isExcelUpload(bytes, fileName)) {
    const XLSX = await import('xlsx');
    const workbook = XLSX.read(buffer, { type: 'array' });
    let best: Array<Omit<Customer, 'id' | 'createdAt' | 'updatedAt'>> = [];
    for (const sheetName of workbook.SheetNames) {
      const sheet = workbook.Sheets[sheetName];
      const grid = XLSX.utils.sheet_to_json<(string | number | boolean | null)[]>(sheet, {
        header: 1,
        defval: '',
        raw: false,
        blankrows: false
      });
      const table = grid.map((row) =>
        (Array.isArray(row) ? row : []).map((cell) => String(cell ?? '').trim())
      );
      const parsed = parseCustomerTable(table);
      if (parsed.length > best.length) best = parsed;
    }
    return best;
  }
  return parseCsvCustomers(decodeSpreadsheetText(bytes));
}

function parseCsvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];

    if (ch === '"') {
      if (inQuotes && next === '"') {
        cell += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }

    if (ch === ',' && !inQuotes) {
      row.push(cell);
      cell = '';
      continue;
    }

    if ((ch === '\n' || ch === '\r') && !inQuotes) {
      if (ch === '\r' && next === '\n') i += 1;
      row.push(cell);
      const hasContent = row.some((c) => c.trim().length > 0);
      if (hasContent) rows.push(row);
      row = [];
      cell = '';
      continue;
    }

    cell += ch;
  }

  row.push(cell);
  if (row.some((c) => c.trim().length > 0)) rows.push(row);

  return rows;
}

export async function bulkImportCustomers(
  customers: Array<Omit<Customer, 'id' | 'createdAt' | 'updatedAt'>>
): Promise<{ created: number; addressesUpdated: number }> {
  const tenantId = requireTenantId();
  const existingSnap = await getDocs(customersCol(tenantId));
  const existingByName = new Map<string, Customer>();
  for (const snap of existingSnap.docs) {
    const data = snap.data() as Customer;
    const key = normalizeCustomerName(String(data.name || ''));
    if (!key) continue;
    existingByName.set(key, { ...data, id: snap.id });
  }

  let created = 0;
  let addressesUpdated = 0;
  for (const customer of customers) {
    const incoming = withSplitCustomerAddresses(customer);
    const key = normalizeCustomerName(incoming.name || '');
    if (!key) continue;

    const existing = existingByName.get(key);
    if (!existing) {
      await addCustomer(incoming);
      existingByName.set(key, { ...incoming, id: 'pending', createdAt: '', updatedAt: '' });
      created += 1;
      continue;
    }

    // Fill / repair addresses on existing customers without overwriting good data.
    const existingSplit = withSplitCustomerAddresses(existing);
    const existingHadCombined =
      existingSplit.billingAddress !== existing.billingAddress ||
      (existingSplit.shippingAddress || '') !== (existing.shippingAddress || '') ||
      (existingSplit.receiverAddress || '') !== (existing.receiverAddress || '');

    const nextBilling =
      incoming.billingAddress ||
      (existingHadCombined ? existingSplit.billingAddress : existing.billingAddress);
    const nextShipping =
      incoming.shippingAddress ||
      (existingHadCombined
        ? existingSplit.shippingAddress || existingSplit.receiverAddress
        : existing.shippingAddress || existing.receiverAddress);

    const billingChanged = (nextBilling || '') !== (existing.billingAddress || '');
    const shippingChanged =
      (nextShipping || '') !== (existing.shippingAddress || existing.receiverAddress || '');

    const fromExistingNote = addressFromCustomerNote(existing.notes || '');
    const notesChanged = fromExistingNote.isAddressNote;
    if (!billingChanged && !shippingChanged && !existingHadCombined && !notesChanged) continue;

    // Prefer incoming addresses when present; otherwise keep repaired existing split.
    await updateCustomer({
      ...existing,
      billingAddress: incoming.billingAddress || existingSplit.billingAddress || existing.billingAddress,
      shippingAddress:
        incoming.shippingAddress ||
        existingSplit.shippingAddress ||
        existing.shippingAddress ||
        existing.receiverAddress,
      receiverAddress:
        incoming.shippingAddress ||
        existingSplit.shippingAddress ||
        existing.shippingAddress ||
        existing.receiverAddress,
      billingName: existing.billingName || incoming.billingName,
      shippingName: existing.shippingName || incoming.shippingName,
      notes: fromExistingNote.isAddressNote ? '' : existing.notes
    });
    addressesUpdated += 1;
  }
  return { created, addressesUpdated };
}
