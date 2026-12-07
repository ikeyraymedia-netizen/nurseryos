import { CustomerDocument } from '../types';
import { creditAppliedAmount } from './creditApplication';
import { invoiceAmountPaid, invoiceBalanceDue } from './documents';

export type InvoiceLifecycle =
  | 'paid'
  | 'processing'
  | 'partial'
  | 'failed'
  | 'viewed'
  | 'sent'
  | 'unpaid';

type InvoiceStatusDoc = Pick<
  CustomerDocument,
  | 'type'
  | 'paymentStatus'
  | 'stripePaidAmountCents'
  | 'grandTotal'
  | 'viewedAt'
  | 'emailSentAt'
  | 'creditApplications'
>;

/** One status for an invoice: paid, processing, viewed, sent, or still unpaid. */
export function invoiceLifecycle(doc: InvoiceStatusDoc): InvoiceLifecycle | null {
  if (doc.type !== 'invoice') return null;
  const paid = invoiceAmountPaid(doc) + creditAppliedAmount(doc);
  const balance = invoiceBalanceDue(doc);
  if (doc.paymentStatus === 'paid' || (paid > 0.009 && balance < 0.009)) return 'paid';
  if (doc.paymentStatus === 'pending') return 'processing';
  if (paid > 0.009 && balance > 0.009) return 'partial';
  if (doc.paymentStatus === 'failed') return 'failed';
  if (String(doc.viewedAt || '').trim()) return 'viewed';
  if (String(doc.emailSentAt || '').trim()) return 'sent';
  return 'unpaid';
}

/** Viewed or sent, when the main status is still about the balance. */
export function invoiceOpenedMark(doc: InvoiceStatusDoc): 'viewed' | 'sent' | null {
  const life = invoiceLifecycle(doc);
  if (life !== 'partial' && life !== 'failed') return null;
  if (String(doc.viewedAt || '').trim()) return 'viewed';
  if (String(doc.emailSentAt || '').trim()) return 'sent';
  return null;
}

export function invoiceLifecycleLabelKey(status: InvoiceLifecycle): string {
  switch (status) {
    case 'paid':
      return 'customers.paid';
    case 'processing':
      return 'invoice.statusProcessing';
    case 'partial':
      return 'invoice.notFullyPaidShort';
    case 'failed':
      return 'invoice.statusFailed';
    case 'viewed':
      return 'invoice.statusViewed';
    case 'sent':
      return 'invoice.statusSent';
    default:
      return 'customers.unpaid';
  }
}

export function invoiceLifecycleClass(status: InvoiceLifecycle): string {
  switch (status) {
    case 'paid':
      return 'bg-emerald-700 text-white';
    case 'processing':
      return 'bg-amber-100 text-amber-800';
    case 'partial':
      return 'bg-amber-500 text-white';
    case 'viewed':
      return 'bg-sky-100 text-sky-900';
    case 'failed':
      return 'bg-rose-100 text-rose-800';
    default:
      return 'bg-slate-100 text-slate-700';
  }
}
