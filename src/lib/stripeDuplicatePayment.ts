const STRIPE_MIN_CHARGE_CENTS = 50;

/** Cash already counted on the invoice, in cents. A paid invoice with no Stripe total counts as fully covered. */
export function coveredInvoiceCents(input: {
  grandTotalCents: number;
  stripePaidAmountCents?: number | null;
  paymentStatus?: string | null;
}): number {
  if (
    typeof input.stripePaidAmountCents === 'number' &&
    Number.isFinite(input.stripePaidAmountCents)
  ) {
    return Math.max(0, Math.round(input.stripePaidAmountCents));
  }
  if (input.paymentStatus === 'paid') return Math.max(0, Math.round(input.grandTotalCents));
  return 0;
}

/**
 * A second Stripe charge after the invoice is already covered is a duplicate.
 * The same checkout session reporting again is ignored.
 */
export function decideStripeInvoicePayment(input: {
  grandTotalCents: number;
  coveredCents: number;
  sessionAlreadyApplied: boolean;
}): 'ignore' | 'duplicate' | 'record' {
  if (input.sessionAlreadyApplied) return 'ignore';
  const grand = Math.max(0, Math.round(input.grandTotalCents));
  const covered = Math.max(0, Math.round(input.coveredCents));
  if (grand - covered < STRIPE_MIN_CHARGE_CENTS) return 'duplicate';
  return 'record';
}
