import {
  arrayUnion,
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  setDoc
} from 'firebase/firestore';
import { auth, db } from '../firebase';
import { bumpInvoicedQuantities } from './invoicing';
import { deleteLinkedQuickbooksDocument } from './quickbooks';

const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export type RestoreBinKind = 'document' | 'order';

export interface RestoreBinItem {
  id: string;
  kind: RestoreBinKind;
  sourceId: string;
  deletedAt: string;
  purgeAfter: string;
  deletedByUserId: string | null;
  deletedByEmail: string | null;
  label: string;
  customerName: string | null;
  detail: string | null;
  /** Invoice modal already reduced the order's invoiced quantities. */
  releasedInvoicedQuantities?: boolean;
  payload: Record<string, unknown>;
}

function binCol(tenantId: string) {
  return collection(db, 'tenants', tenantId, 'restoreBin');
}

function binDoc(tenantId: string, id: string) {
  return doc(db, 'tenants', tenantId, 'restoreBin', id);
}

function isFirestoreTimestamp(value: unknown): boolean {
  return Boolean(
    value &&
      typeof value === 'object' &&
      typeof (value as { toDate?: unknown }).toDate === 'function' &&
      typeof (value as { toMillis?: unknown }).toMillis === 'function'
  );
}

function sanitize<T>(data: T): T {
  if (data instanceof Date || isFirestoreTimestamp(data)) return data;
  if (Array.isArray(data)) return data.map((item) => sanitize(item)) as T;
  if (data && typeof data === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
      if (value === undefined) continue;
      result[key] = sanitize(value);
    }
    return result as T;
  }
  return data;
}

function isPermissionDenied(err: unknown): boolean {
  const code = String((err as { code?: string })?.code || '');
  return code === 'permission-denied' || code.endsWith('/permission-denied');
}

function money(value: unknown): string | null {
  const amount = Number(value);
  if (!Number.isFinite(amount)) return null;
  return `$${amount.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function documentLabel(data: Record<string, unknown>): { label: string; detail: string | null } {
  const type = String(data.type || 'document');
  const name =
    type === 'estimate' ? 'Estimate' : type === 'credit_memo' ? 'Credit memo' : 'Invoice';
  const number = String(data.documentNumber || '').trim();
  const total = money(data.grandTotal);
  const date = String(data.documentDate || '').trim();
  return {
    label: number ? `${name} ${number}` : name,
    detail: [total, date].filter(Boolean).join(' · ') || null
  };
}

function orderLabel(data: Record<string, unknown>): { label: string; detail: string | null } {
  const number = String(data.orderNumber || '').trim();
  const lines = Array.isArray(data.items) ? data.items.length : 0;
  return {
    label: number ? `Order ${number}` : 'Order',
    detail: lines === 1 ? '1 plant' : `${lines} plants`
  };
}

function actor() {
  const user = auth.currentUser;
  return {
    deletedByUserId: user?.uid || null,
    deletedByEmail: user?.email || null
  };
}

async function writeBinItem(
  tenantId: string,
  kind: RestoreBinKind,
  sourceId: string,
  payload: Record<string, unknown>,
  extra?: { releasedInvoicedQuantities?: boolean }
) {
  const deletedAt = new Date().toISOString();
  const described = kind === 'document' ? documentLabel(payload) : orderLabel(payload);
  const item: Omit<RestoreBinItem, 'id'> = {
    kind,
    sourceId,
    deletedAt,
    purgeAfter: new Date(Date.now() + RETENTION_MS).toISOString(),
    ...actor(),
    label: described.label,
    customerName: String(payload.customerName || '').trim() || null,
    detail: described.detail,
    releasedInvoicedQuantities: extra?.releasedInvoicedQuantities === true,
    payload
  };
  await setDoc(binDoc(tenantId, `${kind}__${sourceId}`), sanitize(item));
}

/** Returns false when the bin is not allowed yet, so the caller can still delete. */
export async function archiveDocument(
  tenantId: string,
  documentId: string,
  options?: { releasedInvoicedQuantities?: boolean }
): Promise<boolean> {
  const snap = await getDoc(doc(db, 'tenants', tenantId, 'documents', documentId));
  if (!snap.exists()) return true;
  try {
    await writeBinItem(tenantId, 'document', documentId, snap.data() as Record<string, unknown>, {
      releasedInvoicedQuantities: options?.releasedInvoicedQuantities
    });
    return true;
  } catch (err) {
    if (isPermissionDenied(err)) return false;
    throw err;
  }
}

/** Returns false when the bin is not allowed yet, so the caller can still delete. */
export async function archiveOrder(tenantId: string, orderId: string): Promise<boolean> {
  const snap = await getDoc(doc(db, 'tenants', tenantId, 'orders', orderId));
  if (!snap.exists()) return true;
  try {
    await writeBinItem(tenantId, 'order', orderId, snap.data() as Record<string, unknown>);
    return true;
  } catch (err) {
    if (isPermissionDenied(err)) return false;
    throw err;
  }
}

async function purgeQuickbooks(tenantId: string, item: RestoreBinItem) {
  if (item.kind !== 'document') return;
  const qboInvoiceId = String(item.payload.qboInvoiceId || '').trim();
  if (!qboInvoiceId) return;
  const result = await deleteLinkedQuickbooksDocument({
    tenantId,
    documentId: item.sourceId,
    qboInvoiceId,
    documentType: String(item.payload.type || '')
  });
  if (result?.skipped && result.reason === 'not_found') {
    throw new Error('QuickBooks copy was not removed.');
  }
}

async function purgeExpired(tenantId: string, items: RestoreBinItem[]): Promise<RestoreBinItem[]> {
  const now = Date.now();
  const kept: RestoreBinItem[] = [];
  for (const item of items) {
    if (Date.parse(item.purgeAfter) > now) {
      kept.push(item);
      continue;
    }
    try {
      await purgeQuickbooks(tenantId, item);
      await deleteDoc(binDoc(tenantId, item.id));
    } catch (err) {
      console.warn('Restore bin purge skipped:', err);
      kept.push(item);
    }
  }
  return kept;
}

export async function listRestoreBin(tenantId: string): Promise<RestoreBinItem[]> {
  const snap = await getDocs(binCol(tenantId));
  const items = snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<RestoreBinItem, 'id'>) }));
  const kept = await purgeExpired(tenantId, items);
  return kept.sort((a, b) => String(b.deletedAt).localeCompare(String(a.deletedAt)));
}

async function restoreInvoicedQuantities(tenantId: string, item: RestoreBinItem) {
  if (!item.releasedInvoicedQuantities) return;
  if (item.payload.type !== 'invoice') return;
  const orderId = String(item.payload.orderId || '').trim();
  if (!orderId) return;
  const orderRef = doc(db, 'tenants', tenantId, 'orders', orderId);
  const orderSnap = await getDoc(orderRef);
  if (!orderSnap.exists()) return;
  const items = Array.isArray(orderSnap.data()?.items) ? orderSnap.data()!.items : [];
  const lines = Array.isArray(item.payload.items) ? item.payload.items : [];
  const next = bumpInvoicedQuantities(
    items,
    lines.map((line: { id?: string; quantity?: number }) => ({
      id: String(line.id || ''),
      quantity: Number(line.quantity) || 0
    }))
  );
  await setDoc(orderRef, { items: sanitize(next) }, { merge: true });
}

async function restoreOrderTruck(tenantId: string, orderId: string, payload: Record<string, unknown>) {
  const truckId = String(payload.truckId || '').trim();
  if (!truckId) return payload;
  const truckRef = doc(db, 'tenants', tenantId, 'trucks', truckId);
  const truckSnap = await getDoc(truckRef);
  if (!truckSnap.exists()) {
    return { ...payload, truckId: null };
  }
  await setDoc(truckRef, { orderIds: arrayUnion(orderId) }, { merge: true });
  return payload;
}

export async function restoreBinItem(tenantId: string, item: RestoreBinItem): Promise<void> {
  if (item.kind === 'document') {
    const ref = doc(db, 'tenants', tenantId, 'documents', item.sourceId);
    const existing = await getDoc(ref);
    if (existing.exists()) {
      throw new Error('That document is already in the nursery.');
    }
    await setDoc(ref, sanitize(item.payload));
    await restoreInvoicedQuantities(tenantId, item);
  } else {
    const ref = doc(db, 'tenants', tenantId, 'orders', item.sourceId);
    const existing = await getDoc(ref);
    if (existing.exists()) {
      throw new Error('That order is already in the nursery.');
    }
    const payload = await restoreOrderTruck(tenantId, item.sourceId, item.payload);
    await setDoc(ref, sanitize(payload));
  }
  await deleteDoc(binDoc(tenantId, item.id));
}
