import assert from 'node:assert/strict';
import test from 'node:test';
import {
  creditAppliedAmount,
  creditMemoRemaining,
  planCreditApplication
} from './creditApplication.ts';

test('a credit memo applies only up to the invoice balance', () => {
  const planned = planCreditApplication({
    invoiceId: 'inv',
    invoiceNumber: '4026',
    invoiceBalance: 100,
    creditMemoId: 'cm',
    creditMemoNumber: 'CM-4',
    creditRemaining: 250,
    now: '2026-12-07T12:00:00.000Z'
  });
  assert.ok(!('error' in planned));
  if ('error' in planned) return;
  assert.equal(planned.amount, 100);
  assert.equal(planned.application.invoiceNumber, '4026');
});

test('a smaller credit memo leaves a balance on the invoice', () => {
  const planned = planCreditApplication({
    invoiceId: 'inv',
    invoiceNumber: '4026',
    invoiceBalance: 500,
    creditMemoId: 'cm',
    creditMemoNumber: 'CM-4',
    creditRemaining: 125,
    now: '2026-12-07T12:00:00.000Z'
  });
  assert.ok(!('error' in planned));
  if ('error' in planned) return;
  assert.equal(planned.amount, 125);
});

test('an applied credit memo only has the leftover available', () => {
  const doc = {
    grandTotal: 250,
    creditApplications: [{ amount: 100 }]
  };
  assert.equal(creditAppliedAmount(doc), 100);
  assert.equal(creditMemoRemaining(doc), 150);
});

test('a check refund uses up the credit that is left', () => {
  const doc = {
    grandTotal: 250,
    creditApplications: [{ amount: 100 }],
    creditRefunds: [{ amount: 150 }]
  };
  assert.equal(creditMemoRemaining(doc), 0);
});

test('a used-up credit memo cannot be applied again', () => {
  const planned = planCreditApplication({
    invoiceId: 'inv',
    invoiceNumber: '4026',
    invoiceBalance: 40,
    creditMemoId: 'cm',
    creditMemoNumber: 'CM-4',
    creditRemaining: 0
  });
  assert.ok('error' in planned);
});
