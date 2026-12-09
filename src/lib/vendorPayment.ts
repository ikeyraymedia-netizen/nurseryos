/** Dollars, rounded to cents. */
export function roundPaymentMoney(n: number): number {
  return Math.round((Number(n) || 0) * 100) / 100;
}

/**
 * Spread a new check total across the current per-bill amounts.
 * The last bill absorbs the rounding difference.
 */
export function distributePaymentTotal(current: number[], total: number): number[] {
  if (current.length === 0) return [];
  const next = roundPaymentMoney(Math.max(0, total));
  const safe = current.map((n) => roundPaymentMoney(Math.max(0, n)));
  const sum = roundPaymentMoney(safe.reduce((acc, n) => acc + n, 0));
  if (sum <= 0.009) {
    return safe.map((_, index) => (index === 0 ? next : 0));
  }
  const scaled = safe.map((n) => roundPaymentMoney((n / sum) * next));
  const drift = roundPaymentMoney(next - scaled.reduce((acc, n) => acc + n, 0));
  let at = scaled.length - 1;
  for (let i = scaled.length - 1; i >= 0; i--) {
    if (scaled[i] > 0) {
      at = i;
      break;
    }
  }
  scaled[at] = roundPaymentMoney(scaled[at] + drift);
  return scaled;
}

/** Cash recorded on the bill that has not been sent to QuickBooks yet. */
export function unsyncedVendorPayment(bill: {
  amountPaid?: number;
  qboSyncedPaymentAmount?: number;
}): number {
  const paid = roundPaymentMoney(Math.max(0, Number(bill.amountPaid) || 0));
  const synced = roundPaymentMoney(Math.max(0, Number(bill.qboSyncedPaymentAmount) || 0));
  return roundPaymentMoney(Math.max(0, paid - synced));
}

/** What a saved vendor payment should write back onto one bill. */
export function vendorBillPaymentPatch(
  grandTotal: number,
  amount: number
): { status: 'paid' | 'unpaid'; amountPaid: number; clearPayment: boolean } {
  const paid = roundPaymentMoney(Math.max(0, amount));
  if (paid <= 0.009) {
    return { status: 'unpaid', amountPaid: 0, clearPayment: true };
  }
  const total = roundPaymentMoney(grandTotal);
  return {
    status: paid + 0.009 >= total ? 'paid' : 'unpaid',
    amountPaid: paid,
    clearPayment: false
  };
}

export interface BillPaymentLine {
  Amount?: number;
  LinkedTxn?: Array<{ TxnId?: string; TxnType?: string }>;
}

/** Replace the amounts on a QuickBooks bill payment. A zero amount drops that bill. */
export function rebuildBillPaymentLines(
  lines: BillPaymentLine[],
  amountByBillId: Map<string, number>
): { lines: BillPaymentLine[]; total: number } {
  const next: BillPaymentLine[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    const billId = (line.LinkedTxn || []).find((lt) => lt?.TxnType === 'Bill' && lt.TxnId)?.TxnId;
    if (!billId || !amountByBillId.has(String(billId))) {
      next.push(line);
      continue;
    }
    seen.add(String(billId));
    const amount = roundPaymentMoney(Math.max(0, amountByBillId.get(String(billId)) || 0));
    if (amount <= 0.009) continue;
    next.push({ ...line, Amount: amount });
  }
  for (const [billId, raw] of amountByBillId) {
    if (seen.has(billId)) continue;
    const amount = roundPaymentMoney(Math.max(0, raw));
    if (amount <= 0.009) continue;
    next.push({ Amount: amount, LinkedTxn: [{ TxnId: billId, TxnType: 'Bill' }] });
  }
  const total = roundPaymentMoney(next.reduce((sum, line) => sum + (Number(line.Amount) || 0), 0));
  return { lines: next, total };
}
