import assert from 'node:assert/strict';
import test from 'node:test';
import {
  nurseryFieldsFromQboPayments,
  previouslySyncedInvoiceCash,
  qboCashForInvoice,
  splitReceivePayment,
  unsyncedInvoiceCash
} from './qboPaymentSplit.ts';

test('a credit memo payment is not counted as cash on the invoice', () => {
  const cash = qboCashForInvoice({ Id: '37078', TotalAmt: 4660.5, Balance: 750 }, [
    {
      Id: '39372',
      TotalAmt: 3595.5,
      UnappliedAmt: 0,
      Line: [{ Amount: 3595.5, LinkedTxn: [{ TxnId: '37078', TxnType: 'Invoice' }] }]
    },
    {
      Id: '39394',
      TotalAmt: 0,
      UnappliedAmt: 0,
      Line: [
        { Amount: 315, LinkedTxn: [{ TxnId: '37078', TxnType: 'Invoice' }] },
        { Amount: 315, LinkedTxn: [{ TxnId: '38262', TxnType: 'CreditMemo' }] }
      ]
    }
  ]);
  assert.equal(cash, 3595.5);
});

test('a short payment applies only the cash received', () => {
  const split = splitReceivePayment(3752.9, 3992.9);
  assert.deepEqual(split, { total: 3752.9, applied: 3752.9, unapplied: 0 });
});

test('an overpayment pays the open balance and keeps the extra', () => {
  const split = splitReceivePayment(125.5, 100);
  assert.deepEqual(split, { total: 125.5, applied: 100, unapplied: 25.5 });
});

test('an overpayment on a closed invoice is all credit', () => {
  const split = splitReceivePayment(25, 0);
  assert.deepEqual(split, { total: 25, applied: 0, unapplied: 25 });
});

test('a linked full payment does not count an overpayment as already sent', () => {
  const synced = previouslySyncedInvoiceCash(
    { qboPaymentId: '1', paymentStatus: 'paid', grandTotal: 100 },
    125
  );
  assert.equal(synced, 100);
  assert.equal(
    unsyncedInvoiceCash({ recorded: 125, explicit: true, previouslySynced: synced, qboCash: 100 }),
    25
  );
});

test('a paid flag does not send the unpaid remainder of a QuickBooks partial', () => {
  assert.equal(
    unsyncedInvoiceCash({
      recorded: 1109.2,
      explicit: false,
      previouslySynced: 0,
      qboCash: 891
    }),
    0
  );
});

test('a QuickBooks partial is stored and the invoice stays open', () => {
  const fields = nurseryFieldsFromQboPayments(
    { grandTotal: 5268.5, paymentStatus: '' },
    { Id: '37662', TotalAmt: 5268.5, Balance: 2634.25 },
    [
      {
        Id: '37668',
        TotalAmt: 2634.25,
        UnappliedAmt: 0,
        TxnDate: '2026-10-27',
        Line: [{ Amount: 2634.25, LinkedTxn: [{ TxnId: '37662', TxnType: 'Invoice' }] }]
      }
    ]
  );
  assert.equal(fields.paymentStatus, 'unpaid');
  assert.equal(fields.stripePaidAmountCents, 263425);
  assert.equal(fields.qboPaymentId, '37668');
  assert.equal(fields.qboSyncedPaymentAmount, 2634.25);
  assert.equal(fields.paidAt, '2026-10-27T12:00:00.000Z');
});

test('an invoice marked paid in full reopens when QuickBooks still has a balance', () => {
  const fields = nurseryFieldsFromQboPayments(
    { grandTotal: 1109.2, paymentStatus: 'paid', paymentMethod: 'quickbooks', paidAt: '2026-11-03T12:00:00.000Z' },
    { Id: '37969', TotalAmt: 1109.2, Balance: 218.2 },
    [
      {
        Id: '37995',
        TotalAmt: 891,
        UnappliedAmt: 0,
        TxnDate: '2026-11-03',
        Line: [{ Amount: 891, LinkedTxn: [{ TxnId: '37969', TxnType: 'Invoice' }] }]
      }
    ]
  );
  assert.equal(fields.paymentStatus, 'unpaid');
  assert.equal(fields.stripePaidAmountCents, 89100);
  assert.equal(fields.paidAt, undefined);
});

test('an unapplied credit stays an overpayment', () => {
  const fields = nurseryFieldsFromQboPayments(
    { grandTotal: 10170.2, paymentStatus: 'paid', overpaidAmount: 120, paymentMethod: 'quickbooks' },
    { Id: '36347', TotalAmt: 10050.2, Balance: 0 },
    [
      {
        Id: '36648',
        TotalAmt: 10170.2,
        UnappliedAmt: 120,
        TxnDate: '2026-10-01',
        Line: [{ Amount: 10050.2, LinkedTxn: [{ TxnId: '36347', TxnType: 'Invoice' }] }]
      }
    ]
  );
  assert.equal(fields.stripePaidAmountCents, 1017020);
  assert.equal(fields.overpaidAmount, undefined);
  assert.equal(fields.qboSyncedPaymentAmount, 10170.2);
});

test('cash above the NurseryOS total stays overpaid when QuickBooks has no credit', () => {
  const fields = nurseryFieldsFromQboPayments(
    {
      grandTotal: 16960.5,
      paymentStatus: 'paid',
      stripePaidAmountCents: 1701050,
      overpaidAmount: 50,
      paymentMethod: 'quickbooks'
    },
    { Id: '38128', TotalAmt: 17010.5, Balance: 0 },
    [
      {
        Id: '38135',
        TotalAmt: 17010.5,
        UnappliedAmt: 0,
        TxnDate: '2026-11-07',
        Line: [{ Amount: 17010.5, LinkedTxn: [{ TxnId: '38128', TxnType: 'Invoice' }] }]
      }
    ]
  );
  assert.equal(fields.overpaidAmount, undefined);
  assert.equal(fields.paymentStatus, undefined);
});
