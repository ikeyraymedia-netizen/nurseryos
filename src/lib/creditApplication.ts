import { auth } from '../firebase';
import { CreditApplication } from '../types';

export type { CreditApplication };

export function roundMoney(amount: number): number {
  return Math.round((Number(amount) || 0) * 100) / 100;
}

export function creditAppliedAmount(doc: {
  creditApplications?: Array<Pick<CreditApplication, 'amount'>> | null;
}): number {
  const rows = Array.isArray(doc.creditApplications) ? doc.creditApplications : [];
  return roundMoney(rows.reduce((sum, row) => sum + (Number(row.amount) || 0), 0));
}

export function creditRefundedAmount(doc: {
  creditRefunds?: Array<{ amount?: number | null }> | null;
}): number {
  const rows = Array.isArray(doc.creditRefunds) ? doc.creditRefunds : [];
  return roundMoney(rows.reduce((sum, row) => sum + (Number(row.amount) || 0), 0));
}

/** Credit still available to put on an invoice or mail back as a check. */
export function creditMemoRemaining(doc: {
  grandTotal?: number | null;
  creditApplications?: Array<Pick<CreditApplication, 'amount'>> | null;
  creditRefunds?: Array<{ amount?: number | null }> | null;
}): number {
  return roundMoney(
    Math.max(0, Math.abs(Number(doc.grandTotal) || 0) - creditAppliedAmount(doc) - creditRefundedAmount(doc))
  );
}

export function planCreditApplication(input: {
  invoiceId: string;
  invoiceNumber: string;
  invoiceBalance: number;
  creditMemoId: string;
  creditMemoNumber: string;
  creditRemaining: number;
  now?: string;
}): { amount: number; application: CreditApplication } | { error: string } {
  const amount = roundMoney(Math.min(input.invoiceBalance, input.creditRemaining));
  if (!(amount > 0.009)) {
    return { error: 'This credit memo has nothing left to apply to the invoice.' };
  }
  const appliedAt = input.now || new Date().toISOString();
  return {
    amount,
    application: {
      id: `credapp-${Date.now()}`,
      creditMemoId: input.creditMemoId,
      creditMemoNumber: input.creditMemoNumber,
      invoiceId: input.invoiceId,
      invoiceNumber: input.invoiceNumber,
      amount,
      appliedAt
    }
  };
}

export async function applyCreditMemoToInvoice(params: {
  tenantId: string;
  invoiceId: string;
  creditMemoId: string;
}): Promise<{ amount: number; creditMemoNumber: string; invoiceNumber: string; qboPaymentId: string | null }> {
  const user = auth.currentUser;
  if (!user) throw new Error('Sign in required.');
  const token = await user.getIdToken();
  const res = await fetch('/api/quickbooks/apply-credit', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(params)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error || 'Could not apply this credit memo.');
  return {
    amount: Number(data.amount) || 0,
    creditMemoNumber: String(data.creditMemoNumber || ''),
    invoiceNumber: String(data.invoiceNumber || ''),
    qboPaymentId: data.qboPaymentId ? String(data.qboPaymentId) : null
  };
}
