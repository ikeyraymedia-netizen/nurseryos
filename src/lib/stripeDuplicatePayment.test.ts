import assert from 'node:assert/strict';
import test from 'node:test';
import { coveredInvoiceCents, decideStripeInvoicePayment } from './stripeDuplicatePayment.ts';

test('the first Stripe payment is recorded', () => {
  assert.equal(
    decideStripeInvoicePayment({
      grandTotalCents: 526890,
      coveredCents: 0,
      sessionAlreadyApplied: false
    }),
    'record'
  );
});

test('a second full payment is a duplicate once the invoice is covered', () => {
  assert.equal(
    decideStripeInvoicePayment({
      grandTotalCents: 526890,
      coveredCents: 526890,
      sessionAlreadyApplied: false
    }),
    'duplicate'
  );
});

test('the same checkout session is not applied twice', () => {
  assert.equal(
    decideStripeInvoicePayment({
      grandTotalCents: 526890,
      coveredCents: 526890,
      sessionAlreadyApplied: true
    }),
    'ignore'
  );
});

test('a later payment can still cover a remaining balance', () => {
  assert.equal(
    decideStripeInvoicePayment({
      grandTotalCents: 10000,
      coveredCents: 4000,
      sessionAlreadyApplied: false
    }),
    'record'
  );
});

test('a paid invoice with no Stripe total is already covered', () => {
  assert.equal(
    coveredInvoiceCents({
      grandTotalCents: 526890,
      stripePaidAmountCents: null,
      paymentStatus: 'paid'
    }),
    526890
  );
  assert.equal(
    decideStripeInvoicePayment({
      grandTotalCents: 526890,
      coveredCents: 526890,
      sessionAlreadyApplied: false
    }),
    'duplicate'
  );
});
