/** Cash recorded on an invoice, and how much of it QuickBooks should still receive. */

export interface InvoiceCashDoc {
  grandTotal?: number | null;
  paymentStatus?: string | null;
  stripePaidAmountCents?: number | null;
  overpaidAmount?: number | null;
  paymentMethod?: string | null;
  paidAt?: string | null;
  qboPaymentId?: string | null;
  qboSyncedPaymentAmount?: number | null;
}

export interface QboPaymentLike {
  Id?: string;
  TotalAmt?: number;
  UnappliedAmt?: number;
  TxnDate?: string;
  Line?: Array<{ Amount?: number; LinkedTxn?: Array<{ TxnId?: string; TxnType?: string }> }>;
}

export interface QboInvoiceLike {
  Id?: string;
  TotalAmt?: number;
  Balance?: number;
}

export function roundMoney(amount: number): number {
  return Math.round((Number(amount) || 0) * 100) / 100;
}

/** A stored cent amount is real cash. A paid invoice with no stored amount used its total. */
export function recordedInvoiceCash(doc: InvoiceCashDoc): { amount: number; explicit: boolean } {
  if (typeof doc.stripePaidAmountCents === 'number' && Number.isFinite(doc.stripePaidAmountCents)) {
    return { amount: roundMoney(doc.stripePaidAmountCents / 100), explicit: true };
  }
  if (String(doc.paymentStatus || '') === 'paid') {
    return { amount: roundMoney(Number(doc.grandTotal) || 0), explicit: false };
  }
  return { amount: 0, explicit: false };
}

/**
 * Dollars already sent from NurseryOS. A linked payment with no stored amount covered the
 * invoice total. It did not include an overpayment, because those were not sent.
 */
export function previouslySyncedInvoiceCash(doc: InvoiceCashDoc, recorded: number): number {
  if (typeof doc.qboSyncedPaymentAmount === 'number' && Number.isFinite(doc.qboSyncedPaymentAmount)) {
    return roundMoney(doc.qboSyncedPaymentAmount);
  }
  if (doc.qboPaymentId && String(doc.paymentStatus || '') === 'paid') {
    return roundMoney(Math.min(recorded, Number(doc.grandTotal) || 0));
  }
  return 0;
}

export function paymentOwnerInvoiceId(payment: QboPaymentLike): string | null {
  for (const line of payment.Line || []) {
    for (const linked of line.LinkedTxn || []) {
      if (linked?.TxnType === 'Invoice' && linked.TxnId) return String(linked.TxnId);
    }
  }
  return null;
}

function amountAppliedToInvoice(payment: QboPaymentLike, invoiceId: string): number {
  let applied = 0;
  for (const line of payment.Line || []) {
    const linked = (line.LinkedTxn || []).some(
      (item) => item?.TxnType === 'Invoice' && String(item.TxnId || '') === invoiceId
    );
    if (linked) applied += Number(line.Amount) || 0;
  }
  return applied;
}

/** Cash QuickBooks already holds for this invoice, including a credit left on its payment. */
export function qboCashForInvoice(invoice: QboInvoiceLike, payments: QboPaymentLike[]): number {
  const invoiceId = String(invoice.Id || '');
  let applied = 0;
  let unapplied = 0;
  let sawPayment = false;
  for (const payment of payments) {
    // A $0 payment is a credit memo applied to the invoice, not cash received.
    if (Math.abs(Number(payment.TotalAmt) || 0) <= 0.009) continue;
    const appliedHere = amountAppliedToInvoice(payment, invoiceId);
    const ownsCredit = paymentOwnerInvoiceId(payment) === invoiceId;
    if (appliedHere <= 0.009 && !ownsCredit) continue;
    sawPayment = true;
    applied += appliedHere;
    const extra = Number(payment.UnappliedAmt) || 0;
    if (extra > 0.009 && ownsCredit) unapplied += extra;
  }
  if (!sawPayment && invoice.TotalAmt != null && invoice.Balance != null) {
    const total = Number(invoice.TotalAmt);
    const balance = Number(invoice.Balance);
    if (Number.isFinite(total) && Number.isFinite(balance)) {
      return roundMoney(Math.max(0, total - balance));
    }
  }
  return roundMoney(applied + unapplied);
}

export function unappliedForInvoice(invoiceId: string, payments: QboPaymentLike[]): number {
  let extra = 0;
  for (const payment of payments) {
    const amount = Number(payment.UnappliedAmt) || 0;
    if (amount > 0.009 && paymentOwnerInvoiceId(payment) === invoiceId) extra += amount;
  }
  return roundMoney(extra);
}

/** Apply what the invoice can take. The rest is a credit on the customer. */
export function splitReceivePayment(
  cash: number,
  openBalance: number | null
): { total: number; applied: number; unapplied: number } {
  const total = roundMoney(Math.max(0, cash));
  if (total <= 0.009) return { total: 0, applied: 0, unapplied: 0 };
  const open =
    openBalance == null || !Number.isFinite(openBalance) ? total : Math.max(0, openBalance);
  const applied = roundMoney(Math.min(total, open));
  return { total, applied, unapplied: roundMoney(Math.max(0, total - applied)) };
}

/**
 * Cash still to send. A paid flag with no stored amount is not extra money when
 * QuickBooks already has the payment.
 */
export function unsyncedInvoiceCash(input: {
  recorded: number;
  explicit: boolean;
  previouslySynced: number;
  qboCash: number;
}): number {
  if (!input.explicit && input.qboCash > 0.009) return 0;
  const already = Math.max(roundMoney(input.previouslySynced), roundMoney(input.qboCash));
  return roundMoney(Math.max(0, input.recorded - already));
}

/** Fields to store so NurseryOS shows the payment QuickBooks already has. */
export function nurseryFieldsFromQboPayments(
  doc: InvoiceCashDoc,
  invoice: QboInvoiceLike,
  payments: QboPaymentLike[]
): Record<string, unknown> {
  const osTotal = roundMoney(Number(doc.grandTotal) || 0);
  const recorded = recordedInvoiceCash(doc);
  const qboCash = qboCashForInvoice(invoice, payments);
  const invoiceId = String(invoice.Id || '');
  const unapplied = unappliedForInvoice(invoiceId, payments);
  const balance = Number(invoice.Balance);
  const qbOpen = Number.isFinite(balance) && balance > 0.009;
  const explicitOver = recorded.explicit ? roundMoney(Math.max(0, recorded.amount - osTotal)) : 0;
  const overpaid = roundMoney(Math.max(explicitOver, unapplied, qboCash - osTotal));
  const update: Record<string, unknown> = {};
  const adoptQboCash =
    qboCash > 0.009 && (!recorded.explicit || qboCash > recorded.amount + 0.009);
  const nextCash = adoptQboCash ? qboCash : recorded.amount;
  const stillOwes = nextCash + 0.009 < osTotal;

  if (qbOpen && stillOwes && (!recorded.explicit || recorded.amount + 0.009 < osTotal)) {
    if (String(doc.paymentStatus || '') !== 'unpaid') update.paymentStatus = 'unpaid';
    if (Math.abs(nextCash - recorded.amount) > 0.009 || !recorded.explicit) {
      update.stripePaidAmountCents = Math.round(nextCash * 100);
    }
  } else if (!qbOpen && qboCash > 0.009 && String(doc.paymentStatus || '') !== 'paid') {
    update.paymentStatus = 'paid';
    if (adoptQboCash && nextCash + 0.009 >= osTotal) {
      update.stripePaidAmountCents = Math.round(nextCash * 100);
    }
  } else if (adoptQboCash && nextCash + 0.009 >= osTotal) {
    update.stripePaidAmountCents = Math.round(nextCash * 100);
    if (String(doc.paymentStatus || '') !== 'paid') update.paymentStatus = 'paid';
  }

  if (Math.abs((Number(doc.overpaidAmount) || 0) - overpaid) > 0.009) {
    update.overpaidAmount = overpaid;
  }

  if (!doc.paymentMethod && qboCash > 0.009) update.paymentMethod = 'quickbooks';
  if (!doc.paidAt && nextCash > 0.009 && (update.paymentStatus || qboCash > 0.009)) {
    const dates = (payments || [])
      .map((payment) => String(payment.TxnDate || ''))
      .filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(date))
      .sort();
    if (dates.length) update.paidAt = `${dates[dates.length - 1]}T12:00:00.000Z`;
  }

  const linked = payments.find((payment) => amountAppliedToInvoice(payment, invoiceId) > 0.009);
  if (linked?.Id && !doc.qboPaymentId) update.qboPaymentId = String(linked.Id);

  if (qboCash > 0.009) {
    const syncedFloor = recorded.explicit ? Math.min(recorded.amount, qboCash) : qboCash;
    const current = Number(doc.qboSyncedPaymentAmount);
    if (!Number.isFinite(current) || syncedFloor > current + 0.009) {
      update.qboSyncedPaymentAmount = roundMoney(syncedFloor);
    }
  }

  return update;
}
