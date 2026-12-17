import {
  collection,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  orderBy,
  query,
  setDoc,
  updateDoc,
  deleteDoc,
  runTransaction,
  where
} from 'firebase/firestore';
import { db } from '../firebase';
import { CreditRefund, CustomerDocument, CustomerDocumentType, CustomerOrder } from '../types';
import {
  projectOrderOntoInvoices,
  withInvoicedQuantitiesFromInvoices
} from './invoicing';
import { deleteLinkedQuickbooksDocument, fetchHighestQuickbooksDocNumber } from './quickbooks';
import { archiveDocument } from './restoreBin';
import { notifyPushEvent } from './pushNotifications';
import { applyManualInvoicePayment, setRecordedInvoicePayment } from './manualPayment';
import { creditAppliedAmount, creditMemoRemaining } from './creditApplication';
import { isBayouStateTenant } from './bayouTenant';

let activeTenantId: string | null = null;

export function setDocumentsTenant(tenantId: string | null) {
  activeTenantId = tenantId;
}

function requireTenantId(): string {
  if (!activeTenantId) {
    throw new Error('No active nursery selected.');
  }
  return activeTenantId;
}

function documentsCol(tenantId: string) {
  return collection(db, 'tenants', tenantId, 'documents');
}

function documentDoc(tenantId: string, id: string) {
  return doc(db, 'tenants', tenantId, 'documents', id);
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

export function subscribeToCustomerDocuments(
  customerId: string,
  callback: (docs: CustomerDocument[]) => void
): () => void {
  if (!activeTenantId || !customerId) {
    callback([]);
    return () => {};
  }

  // Sort on the client: an orderBy here needs a composite index, and without it the
  // listener fails and the list never updates after saves.
  const q = query(documentsCol(activeTenantId), where('customerId', '==', customerId));

  return onSnapshot(
    q,
    (snapshot) => {
      const docs: CustomerDocument[] = [];
      snapshot.forEach((snap) => {
        docs.push({ id: snap.id, ...(snap.data() as Omit<CustomerDocument, 'id'>) });
      });
      docs.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
      callback(docs);
    },
    (error) => {
      console.error('Error subscribing to customer documents:', error);
      callback([]);
    }
  );
}

export async function addCustomerDocument(
  data: Omit<CustomerDocument, 'id' | 'createdAt' | 'updatedAt'>
): Promise<string> {
  const tenantId = requireTenantId();
  const id = `doc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const now = new Date().toISOString();
  const payload = sanitizeForFirestore({
    ...data,
    createdAt: now,
    updatedAt: now
  });
  await setDoc(documentDoc(tenantId, id), payload);
  return id;
}

export async function updateDocumentLineCosts(
  documentId: string,
  items: CustomerDocument['items']
): Promise<void> {
  const tenantId = requireTenantId();
  await updateDoc(documentDoc(tenantId, documentId), {
    items: sanitizeForFirestore(items),
    updatedAt: new Date().toISOString()
  });
}

/**
 * Invoice/estimate saves used to write `unitCost: 0` as a placeholder, so a $0 on the
 * document must not hide a real cost entered later on the order.
 */
export function resolveLineUnitCost(
  orderCost: number | undefined | null,
  documentCost: number | undefined | null
): number {
  const fromDoc = typeof documentCost === 'number' && Number.isFinite(documentCost) ? documentCost : null;
  const fromOrder = typeof orderCost === 'number' && Number.isFinite(orderCost) ? orderCost : null;
  if (fromDoc != null && fromDoc > 0) return fromDoc;
  if (fromOrder != null) return fromOrder;
  return fromDoc ?? 0;
}

/** Copy an order line's cost onto every saved document linked to that order. */
export async function syncOrderLineCostToDocuments(
  orderId: string,
  itemId: string,
  unitCost: number | undefined
): Promise<void> {
  const tenantId = requireTenantId();
  const snapshot = await getDocs(query(documentsCol(tenantId), where('orderId', '==', orderId)));
  const now = new Date().toISOString();
  await Promise.all(
    snapshot.docs.map(async (snap) => {
      const data = snap.data() as Omit<CustomerDocument, 'id'>;
      if (data.type === 'credit_memo') return;
      const items = data.items || [];
      if (!items.some((item) => item.id === itemId)) return;
      const nextItems = items.map((item) =>
        item.id === itemId ? { ...item, unitCost } : item
      );
      await updateDoc(documentDoc(tenantId, snap.id), {
        items: sanitizeForFirestore(nextItems),
        updatedAt: now
      });
    })
  );
}

/**
 * After an order's plants change, rewrite the linked invoice so it shows the
 * same plants, sizes, and quantities. Prices already on the invoice stay.
 * Returns the order with invoiced quantities brought in line, when that changed.
 */
export async function syncInvoicesFromOrder(order: CustomerOrder): Promise<CustomerOrder | null> {
  const tenantId = requireTenantId();
  const linked = await listDocumentsForOrder(order.id);
  const projection = projectOrderOntoInvoices(order.items, linked);
  if (projection.updates.length === 0 && projection.invoicedById.size === 0) return null;

  const now = new Date().toISOString();
  const invoiceById = new Map(linked.map((doc) => [doc.id, doc]));
  await Promise.all(
    projection.updates.map((update) => {
      const invoice = invoiceById.get(update.id);
      const payment = invoice ? paymentFieldsAfterInvoiceTotal(invoice, update.grandTotal) : null;
      return updateDoc(
        documentDoc(tenantId, update.id),
        sanitizeForFirestore({
          items: update.items,
          subtotal: update.subtotal,
          salesTax: update.salesTax,
          grandTotal: update.grandTotal,
          ...(payment || {}),
          updatedAt: now
        })
      );
    })
  );

  const items = withInvoicedQuantitiesFromInvoices(order.items, projection.invoicedById);
  if (!items) return null;
  return { ...order, items };
}

/** Record that this document was emailed without rewriting totals or QuickBooks fields. */
export async function stampCustomerDocumentEmailed(
  documentId: string,
  fields: { customerEmail?: string; customerEmailCc?: string; emailSentAt: string }
): Promise<void> {
  const tenantId = requireTenantId();
  await updateDoc(
    documentDoc(tenantId, documentId),
    sanitizeForFirestore({
      ...fields,
      updatedAt: new Date().toISOString()
    })
  );
}

/** Save the invoice card-fee switch. The percent lives on the nursery settings. */
export async function stampInvoiceCardFee(
  documentId: string,
  fields: { cardFeeEnabled: boolean }
): Promise<void> {
  const tenantId = requireTenantId();
  await updateDoc(
    documentDoc(tenantId, documentId),
    sanitizeForFirestore({
      cardFeeEnabled: fields.cardFeeEnabled,
      cardFeePercent: null,
      updatedAt: new Date().toISOString()
    })
  );
}

/** Use up leftover credit by recording the check that was mailed. The credit memo stays. */
export async function recordCreditCheckRefund(input: {
  documentId: string;
  checkNumber: string;
  amount?: number;
}): Promise<CreditRefund> {
  const tenantId = requireTenantId();
  const checkNumber = String(input.checkNumber || '').trim();
  if (!checkNumber || checkNumber.length > 40) {
    throw new Error('Enter the check number.');
  }
  const ref = documentDoc(tenantId, input.documentId);
  return runTransaction(db, async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists()) throw new Error('Credit memo was not found.');
    const data = { id: snap.id, ...(snap.data() as Omit<CustomerDocument, 'id'>) };
    if (data.type !== 'credit_memo') throw new Error('Record a check refund on a credit memo.');
    const remaining = creditMemoRemaining(data);
    const requested = input.amount == null ? remaining : Number(input.amount);
    const amount = Math.round((Number(requested) || 0) * 100) / 100;
    if (amount <= 0.009 || amount > remaining + 0.009) {
      throw new Error('That credit memo has nothing left to refund.');
    }
    const row: CreditRefund = {
      id: `credref-${Date.now()}`,
      amount,
      checkNumber,
      refundedAt: new Date().toISOString()
    };
    tx.update(ref, {
      creditRefunds: [...(Array.isArray(data.creditRefunds) ? data.creditRefunds : []), row],
      updatedAt: row.refundedAt
    });
    return row;
  });
}

export async function updateCustomerDocument(document: CustomerDocument): Promise<void> {
  const tenantId = requireTenantId();
  const { id, ...rest } = document;
  await updateDoc(
    documentDoc(tenantId, id),
    sanitizeForFirestore({
      ...rest,
      updatedAt: new Date().toISOString()
    })
  );
}

export function localTodayKey(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Cash already recorded on an invoice. A paid invoice with no stored amount used its total. */
export function invoiceAmountPaid(
  doc: Pick<CustomerDocument, 'type' | 'paymentStatus' | 'stripePaidAmountCents' | 'grandTotal'>
): number {
  if (doc.type !== 'invoice') return 0;
  if (typeof doc.stripePaidAmountCents === 'number' && Number.isFinite(doc.stripePaidAmountCents)) {
    return doc.stripePaidAmountCents / 100;
  }
  if (doc.paymentStatus === 'paid') return Number(doc.grandTotal) || 0;
  return 0;
}

/** What is still owed. Cash and credit memos placed on the invoice both reduce this. */
export function invoiceBalanceDue(
  doc: Pick<
    CustomerDocument,
    'type' | 'paymentStatus' | 'stripePaidAmountCents' | 'grandTotal' | 'creditApplications'
  >
): number {
  if (doc.type !== 'invoice') return Math.max(0, Number(doc.grandTotal) || 0);
  const covered = invoiceAmountPaid(doc) + creditAppliedAmount(doc);
  return Math.max(0, Number(((Number(doc.grandTotal) || 0) - covered).toFixed(2)));
}

/**
 * Adding lines (or otherwise raising the total) past the recorded payment
 * reopens the invoice. The original payment stays on the document.
 */
export function paymentFieldsAfterInvoiceTotal(
  doc: CustomerDocument,
  newGrandTotal: number
): {
  paymentStatus: 'paid' | 'unpaid';
  stripePaidAmountCents: number;
  overpaidAmount: number;
} | null {
  if (doc.type !== 'invoice') return null;
  const cash = invoiceAmountPaid(doc);
  const covered = cash + creditAppliedAmount(doc);
  if (covered <= 0.009 && doc.paymentStatus !== 'paid') return null;
  const cashCents = Math.round(cash * 100);
  const coveredCents = Math.round(covered * 100);
  const newCents = Math.round((Number(newGrandTotal) || 0) * 100);
  if (newCents <= coveredCents) {
    const over = (cashCents - newCents) / 100;
    return {
      paymentStatus: 'paid',
      stripePaidAmountCents: cashCents,
      overpaidAmount: over > 0.009 ? Number(over.toFixed(2)) : 0
    };
  }
  return {
    paymentStatus: 'unpaid',
    stripePaidAmountCents: cashCents,
    overpaidAmount: 0
  };
}

/** Calendar day shown for a stored paidAt, in the viewer's local timezone. */
export function paidDateKey(paidAt?: string | null): string {
  const raw = String(paidAt || '');
  if (/^\d{4}-\d{2}-\d{2}T12:00:00/.test(raw)) return raw.slice(0, 10);
  const parsed = raw ? new Date(raw) : new Date();
  if (Number.isNaN(parsed.getTime())) return localTodayKey();
  const month = String(parsed.getMonth() + 1).padStart(2, '0');
  const day = String(parsed.getDate()).padStart(2, '0');
  return `${parsed.getFullYear()}-${month}-${day}`;
}

export function paidAtFromDateKey(dateKey?: string | null): string {
  const key = String(dateKey || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(key) || key === localTodayKey()) {
    return new Date().toISOString();
  }
  return `${key}T12:00:00.000Z`;
}

export async function markCustomerInvoicePaid(
  document: CustomerDocument,
  payment: {
    method: Exclude<CustomerDocument['paymentMethod'], 'stripe' | 'quickbooks' | undefined>;
    reference?: string;
    paidDate?: string;
    /** Dollars received on this payment. Omitted means the remaining balance. */
    amount?: number;
  }
): Promise<{
  paymentStatus: 'paid' | 'unpaid';
  stripePaidAmountCents: number;
  overpaidAmount: number;
  paidAt: string;
  amountReceived: number;
}> {
  if (document.type !== 'invoice') {
    throw new Error('Only invoices can be marked paid.');
  }
  const remaining = invoiceBalanceDue(document);
  const amount =
    payment.amount != null && Number.isFinite(payment.amount) ? payment.amount : remaining;
  if (!(amount > 0)) {
    throw new Error('Enter the amount that was paid.');
  }
  const applied = applyManualInvoicePayment(
    document.grandTotal || 0,
    invoiceAmountPaid(document),
    amount
  );
  const paidAt = paidAtFromDateKey(payment.paidDate);
  await updateCustomerDocument({
    ...document,
    paymentStatus: applied.paymentStatus,
    paidAt,
    paymentMethod: payment.method,
    paymentReference: payment.reference?.trim() || undefined,
    stripePaidAmountCents: applied.stripePaidAmountCents,
    overpaidAmount: applied.overpaidAmount
  });

  const tenantId = requireTenantId();
  void notifyPushEvent({
    tenantId,
    type: 'invoice_paid',
    title: `Payment received · ${document.documentNumber}`,
    body: `${document.billToName || document.customerName || 'Customer'} · $${applied.amountReceived.toFixed(2)}`,
    url: '/?tab=customers'
  });
  return { ...applied, paidAt };
}

/**
 * Replace the payment already recorded on an invoice.
 * Use this when a paid invoice needs a later correction. A new payment still
 * goes through markCustomerInvoicePaid, which adds to the amount on file.
 */
export async function correctCustomerInvoicePayment(
  document: CustomerDocument,
  payment: {
    method: NonNullable<CustomerDocument['paymentMethod']>;
    reference?: string;
    paidDate?: string;
    /** Dollars now on file. Zero clears the payment. */
    amount: number;
  }
): Promise<{
  paymentStatus: 'paid' | 'unpaid';
  stripePaidAmountCents: number;
  overpaidAmount: number;
  paidAt: string | null;
  amountReceived: number;
}> {
  if (document.type !== 'invoice') {
    throw new Error('Only invoices can be marked paid.');
  }
  const amount = Number.isFinite(payment.amount) ? payment.amount : 0;
  if (amount < 0) {
    throw new Error('Enter the amount that was paid.');
  }
  const applied = setRecordedInvoicePayment(document.grandTotal || 0, amount);
  const cleared = applied.stripePaidAmountCents <= 0;
  const paidAt = cleared ? null : paidAtFromDateKey(payment.paidDate);
  await updateCustomerDocument({
    ...document,
    paymentStatus: applied.paymentStatus,
    paidAt,
    paymentMethod: cleared ? null : payment.method,
    paymentReference: cleared ? null : payment.reference?.trim() || null,
    stripePaidAmountCents: applied.stripePaidAmountCents,
    overpaidAmount: applied.overpaidAmount
  } as CustomerDocument);
  return { ...applied, paidAt };
}

export async function deleteCustomerDocument(
  documentId: string,
  options?: { releasedInvoicedQuantities?: boolean }
): Promise<void> {
  const tenantId = requireTenantId();
  const archived = await archiveDocument(tenantId, documentId, options);
  if (!archived) {
    await deleteLinkedQuickbooksDocument({ tenantId, documentId });
  }
  await deleteDoc(documentDoc(tenantId, documentId));
}

/** Invoices/estimates/credit memos created from a plant order. */
export async function listDocumentsForOrder(orderId: string): Promise<CustomerDocument[]> {
  const tenantId = requireTenantId();
  const id = String(orderId || '').trim();
  if (!id) return [];

  try {
    const snapshot = await getDocs(
      query(documentsCol(tenantId), where('orderId', '==', id))
    );
    const docs: CustomerDocument[] = [];
    snapshot.forEach((snap) => {
      docs.push({ id: snap.id, ...(snap.data() as Omit<CustomerDocument, 'id'>) });
    });
    return docs;
  } catch (err) {
    console.warn('listDocumentsForOrder query failed, scanning all docs:', err);
    const all = await listAllDocuments();
    return all.filter((d) => String(d.orderId || '').trim() === id);
  }
}

/**
 * For ops views: drop estimates whose plant order was deleted.
 * Invoices and credit memos are always kept — they are the sales ledger
 * even after the plant order is removed or hidden from the yard list.
 */
export function filterDocumentsForLiveOrders(
  documents: CustomerDocument[],
  liveOrders: Array<{ id: string }> | Set<string>
): CustomerDocument[] {
  const liveIds =
    liveOrders instanceof Set ? liveOrders : new Set(liveOrders.map((o) => o.id));
  return documents.filter((d) => {
    if (d.type === 'invoice' || d.type === 'credit_memo') return true;
    const orderId = String(d.orderId || '').trim();
    if (!orderId) return true;
    return liveIds.has(orderId);
  });
}

/** All invoices + credit memos for sales totals (never drop by order lifecycle). */
export function salesLedgerDocuments(
  documents: CustomerDocument[]
): CustomerDocument[] {
  return documents.filter((d) => d.type === 'invoice' || d.type === 'credit_memo');
}

export async function listAllDocuments(): Promise<CustomerDocument[]> {
  const tenantId = requireTenantId();
  try {
    const snapshot = await getDocs(query(documentsCol(tenantId), orderBy('createdAt', 'desc')));
    const docs: CustomerDocument[] = [];
    snapshot.forEach((snap) => {
      docs.push({ id: snap.id, ...(snap.data() as Omit<CustomerDocument, 'id'>) });
    });
    return docs;
  } catch (err) {
    console.warn('Ordered documents query failed, falling back:', err);
    const snapshot = await getDocs(documentsCol(tenantId));
    const docs: CustomerDocument[] = [];
    snapshot.forEach((snap) => {
      docs.push({ id: snap.id, ...(snap.data() as Omit<CustomerDocument, 'id'>) });
    });
    docs.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return docs;
  }
}

export const DOCUMENT_NUMBER_START = 1000;
/** Bayou State invoices start a short sequence here. Older long numbers are left in place. */
export const BAYOU_INVOICE_NUMBER_START = 4000;
/** Invoice numbers at or above this are the old long series and do not advance the short sequence. */
const LEGACY_LONG_INVOICE_NUMBER = 100_000;

export function documentNumberStart(
  type: CustomerDocumentType,
  tenantId?: string | null
): number {
  if (type === 'invoice' && isBayouStateTenant(tenantId)) {
    return BAYOU_INVOICE_NUMBER_START;
  }
  return DOCUMENT_NUMBER_START;
}

/** Next number in a sequence. Numbers outside the sequence are ignored. */
export function nextNumberInSequence(
  used: Array<number | null | undefined>,
  start: number,
  ignoreAtOrAbove = Infinity
): number {
  let max = start - 1;
  for (const value of used) {
    if (value == null || !Number.isFinite(value)) continue;
    if (value < start || value >= ignoreAtOrAbove) continue;
    if (value > max) max = value;
  }
  return max + 1;
}

/** True when a number is an estimate sequence (EST-1234), not an invoice. */
export function isEstimateDocumentNumber(
  documentNumber: string | undefined | null
): boolean {
  return /^EST[- ]?\d+/i.test(String(documentNumber || '').trim());
}

/**
 * An estimate filed as an invoice needs the next plain invoice number.
 * Invoices already saved under an EST- number are left alone.
 */
export function invoiceNumberNeedsFreshAllocation(params: {
  type: CustomerDocumentType;
  enteredNumber: string;
  priorType?: string | null;
  tenantId?: string | null;
}): boolean {
  if (params.type !== 'invoice') return false;
  if (params.priorType === 'invoice') return false;
  const entered = params.enteredNumber.trim();
  return (
    !entered ||
    entered === defaultDocumentNumber('invoice') ||
    entered === defaultDocumentNumber('invoice', undefined, params.tenantId) ||
    isEstimateDocumentNumber(entered)
  );
}

/** Extract a sequential integer from a document number, if it looks sequential. */
export function parseSequentialDocumentNumber(
  documentNumber: string | undefined | null,
  type: CustomerDocumentType
): number | null {
  const raw = String(documentNumber || '').trim();
  if (!raw) return null;
  if (type === 'estimate') {
    const est = raw.match(/^EST-(\d+)$/i);
    if (est) return Number(est[1]);
    return null;
  }
  if (type === 'credit_memo') {
    const cm = raw.match(/^CM-(\d+)$/i);
    if (cm) return Number(cm[1]);
    return null;
  }
  // Invoices: plain digits (1000) or legacy INV-1000
  const inv = raw.match(/^(?:INV-)?(\d+)$/i);
  if (!inv) return null;
  return Number(inv[1]);
}

/**
 * Next document number for this nursery.
 * Invoices: 1000, 1001… (Bayou State: 4000, 4001…, leaving older long numbers in place)
 * Estimates: EST-1000…
 * Credit memos: CM-1000…
 * Continues from the highest existing number of that type (never below the start).
 * When QuickBooks is connected, also skips numbers already used in QBO
 * (e.g. invoices created only in QuickBooks).
 */
export async function nextDocumentNumber(
  type: CustomerDocumentType,
  opts?: { considerQuickbooks?: boolean; tenantId?: string }
): Promise<string> {
  const tenantId = opts?.tenantId || activeTenantId;
  const start = documentNumberStart(type, tenantId);
  const ignoreAtOrAbove =
    type === 'invoice' && start === BAYOU_INVOICE_NUMBER_START
      ? LEGACY_LONG_INVOICE_NUMBER
      : Infinity;
  const docs = await listAllDocuments();
  const used: number[] = [];
  for (const d of docs) {
    if (d.type !== type) continue;
    const n = parseSequentialDocumentNumber(d.documentNumber, type);
    if (n != null) used.push(n);
    // Also honor numbers QuickBooks assigned (may be plain digits without EST-/CM-).
    const qboRaw = String(d.qboDocNumber || '').trim();
    if (qboRaw) {
      const qboN =
        parseSequentialDocumentNumber(qboRaw, type) ??
        (/^\d+$/.test(qboRaw) ? Number(qboRaw) : null);
      if (qboN != null) used.push(qboN);
    }
  }

  if (opts?.considerQuickbooks && tenantId) {
    try {
      const qboMax = await fetchHighestQuickbooksDocNumber(tenantId, type);
      if (qboMax != null) used.push(qboMax);
    } catch (err) {
      console.warn('[documents] could not read QBO doc numbers', err);
    }
  }

  const next = nextNumberInSequence(used, start, ignoreAtOrAbove);
  if (type === 'estimate') return `EST-${next}`;
  if (type === 'credit_memo') return `CM-${next}`;
  return String(next);
}

function sameDocNumber(a: string | undefined | null, b: string, type: CustomerDocumentType): boolean {
  const x = String(a || '').trim();
  if (!x) return false;
  if (x.toLowerCase() === b.toLowerCase()) return true;
  const nx = parseSequentialDocumentNumber(x, type);
  const nb = parseSequentialDocumentNumber(b, type);
  return nx != null && nb != null && nx === nb;
}

/** True when another document of this type already uses the number (here or in QuickBooks). */
export async function isDocumentNumberTaken(
  type: CustomerDocumentType,
  documentNumber: string,
  excludeDocumentId?: string | null
): Promise<boolean> {
  const wanted = String(documentNumber || '').trim();
  if (!wanted) return false;
  const docs = await listAllDocuments();
  return docs.some(
    (d) =>
      d.type === type &&
      d.id !== excludeDocumentId &&
      (sameDocNumber(d.documentNumber, wanted, type) ||
        sameDocNumber(d.qboDocNumber, wanted, type))
  );
}

/** Sync fallback before async allocation finishes. */
export function defaultDocumentNumber(
  type: CustomerDocumentType,
  _orderNumber?: string,
  tenantId?: string | null
): string {
  const start = type === 'invoice' ? documentNumberStart(type, tenantId) : DOCUMENT_NUMBER_START;
  if (type === 'estimate') return `EST-${start}`;
  if (type === 'credit_memo') return `CM-${start}`;
  return String(start);
}

export function subscribeToDocuments(
  callback: (docs: CustomerDocument[]) => void
): () => void {
  if (!activeTenantId) {
    callback([]);
    return () => {};
  }
  const tenantId = activeTenantId;
  const q = query(documentsCol(tenantId), orderBy('createdAt', 'desc'));

  return onSnapshot(
    q,
    (snapshot) => {
      const docs: CustomerDocument[] = [];
      snapshot.forEach((snap) => {
        docs.push({ id: snap.id, ...(snap.data() as Omit<CustomerDocument, 'id'>) });
      });
      callback(docs);
    },
    (error) => {
      console.error('Error subscribing to documents:', error);
      getDocs(documentsCol(tenantId))
        .then((snapshot) => {
          const docs: CustomerDocument[] = [];
          snapshot.forEach((snap) => {
            docs.push({ id: snap.id, ...(snap.data() as Omit<CustomerDocument, 'id'>) });
          });
          docs.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
          callback(docs);
        })
        .catch((err) => console.error('Documents fallback failed:', err));
    }
  );
}

export async function getCustomerDocument(documentId: string): Promise<CustomerDocument | null> {
  if (!activeTenantId || !documentId) return null;
  const snap = await getDoc(documentDoc(activeTenantId, documentId));
  if (!snap.exists()) return null;
  return { id: snap.id, ...(snap.data() as Omit<CustomerDocument, 'id'>) };
}

export function subscribeToDocument(
  documentId: string,
  callback: (doc: CustomerDocument | null) => void
): () => void {
  if (!activeTenantId || !documentId) {
    callback(null);
    return () => {};
  }
  const tenantId = activeTenantId;
  return onSnapshot(
    documentDoc(tenantId, documentId),
    (snap) => {
      if (!snap.exists()) {
        callback(null);
        return;
      }
      callback({ id: snap.id, ...(snap.data() as Omit<CustomerDocument, 'id'>) });
    },
    (error) => {
      console.error('Error subscribing to document:', error);
      callback(null);
    }
  );
}
