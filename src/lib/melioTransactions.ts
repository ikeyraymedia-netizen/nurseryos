/** One Melio payment, in dollars, ready to show on the purchasing list. */
export interface MelioTransaction {
  id: string;
  status: string;
  amount: number;
  fee: number;
  createdAt: string;
  deductionDate: string;
  deliveryDate: string;
  note: string;
  failure: string;
  vendorName: string;
  bills: Array<{ billNumber: string; vendorInvoiceNumber?: string }>;
}

function dollars(cents: unknown): number {
  const n = Number(cents);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n) / 100;
}

function failureText(raw: any): string {
  const reason = raw?.failureReason;
  if (reason && typeof reason === 'object') {
    return String(reason.message || reason.code || '').trim();
  }
  if (typeof reason === 'string') return reason.trim();
  return String(raw?.failureMessage || raw?.error?.message || '').trim();
}

/** Shape a Melio payment resource. Amounts on the API are cents. */
export function melioPaymentFromApi(raw: any): MelioTransaction | null {
  const id = String(raw?.id || '').trim();
  if (!id) return null;
  const fees = Array.isArray(raw?.fees) ? raw.fees : [];
  const feeCents = fees.reduce((sum: number, fee: any) => sum + (Number(fee?.amount) || 0), 0);
  return {
    id,
    status: String(raw?.status || '').trim() || 'scheduled',
    amount: dollars(raw?.amount),
    fee: dollars(feeCents),
    createdAt: String(raw?.createdAt || '').trim(),
    deductionDate: String(raw?.deductionDate || '').slice(0, 10),
    deliveryDate: String(raw?.deliveryDate || '').slice(0, 10),
    note: String(raw?.noteToSelf || raw?.noteToRecipient || '').trim(),
    failure: failureText(raw),
    vendorName: '',
    bills: []
  };
}

/** Payments already written onto vendor bills, one row per Melio payment. */
export function melioTransactionsFromBills(
  bills: Array<{
    melioPaymentId?: string | null;
    melioPaymentStatus?: string | null;
    melioPaymentError?: string | null;
    vendorName?: string;
    billNumber?: string;
    vendorInvoiceNumber?: string;
    grandTotal?: number;
    amountPaid?: number;
    paidAt?: string | null;
    updatedAt?: string;
    status?: string;
  }>
): MelioTransaction[] {
  const groups = new Map<string, MelioTransaction>();
  for (const bill of bills) {
    const id = String(bill.melioPaymentId || '').trim();
    if (!id) continue;
    const share =
      (Number(bill.amountPaid) || 0) > 0.009
        ? Number(bill.amountPaid) || 0
        : Number(bill.grandTotal) || 0;
    const existing = groups.get(id);
    const billRef = {
      billNumber: String(bill.billNumber || '').trim(),
      vendorInvoiceNumber: String(bill.vendorInvoiceNumber || '').trim() || undefined
    };
    if (!existing) {
      groups.set(id, {
        id,
        status: String(bill.melioPaymentStatus || bill.status || '').trim(),
        amount: Math.round(share * 100) / 100,
        fee: 0,
        createdAt: String(bill.paidAt || bill.updatedAt || ''),
        deductionDate: '',
        deliveryDate: '',
        note: '',
        failure: String(bill.melioPaymentError || '').trim(),
        vendorName: String(bill.vendorName || '').trim(),
        bills: billRef.billNumber ? [billRef] : []
      });
      continue;
    }
    existing.amount = Math.round((existing.amount + share) * 100) / 100;
    if (billRef.billNumber && !existing.bills.some((row) => row.billNumber === billRef.billNumber)) {
      existing.bills.push(billRef);
    }
    if (!existing.vendorName) existing.vendorName = String(bill.vendorName || '').trim();
  }
  return [...groups.values()];
}

/** Melio's list wins for money and dates. Bills fill in the vendor and invoice numbers. */
export function mergeMelioTransactions(
  apiRows: MelioTransaction[],
  localRows: MelioTransaction[]
): MelioTransaction[] {
  const byId = new Map<string, MelioTransaction>();
  for (const row of localRows) byId.set(row.id, row);
  for (const row of apiRows) {
    const existing = byId.get(row.id);
    byId.set(row.id, {
      ...row,
      vendorName: existing?.vendorName || row.vendorName,
      bills: existing?.bills.length ? existing.bills : row.bills,
      amount: row.amount > 0.009 ? row.amount : existing?.amount || 0,
      createdAt: row.createdAt || existing?.createdAt || '',
      failure: row.failure || existing?.failure || ''
    });
  }
  return [...byId.values()].sort((a, b) =>
    (b.createdAt || b.deductionDate).localeCompare(a.createdAt || a.deductionDate)
  );
}
