import assert from 'node:assert/strict';
import test from 'node:test';
import {
  distributePaymentTotal,
  rebuildBillPaymentLines,
  unsyncedVendorPayment,
  vendorBillPaymentPatch
} from './vendorPayment.ts';

test('unsynced vendor cash is what QuickBooks has not received', () => {
  assert.equal(unsyncedVendorPayment({ amountPaid: 100000, qboSyncedPaymentAmount: 80000 }), 20000);
  assert.equal(unsyncedVendorPayment({ amountPaid: 80000, qboSyncedPaymentAmount: 80000 }), 0);
});

test('a lower check total keeps each bill share', () => {
  assert.deepEqual(distributePaymentTotal([100, 50], 75), [50, 25]);
});

test('a new total lands on the first bill when nothing was allocated', () => {
  assert.deepEqual(distributePaymentTotal([0, 0], 40), [40, 0]);
});

test('zero clears the bill and a short amount leaves it open', () => {
  assert.deepEqual(vendorBillPaymentPatch(100, 0), {
    status: 'unpaid',
    amountPaid: 0,
    clearPayment: true
  });
  assert.deepEqual(vendorBillPaymentPatch(100, 40), {
    status: 'unpaid',
    amountPaid: 40,
    clearPayment: false
  });
  assert.equal(vendorBillPaymentPatch(100, 100).status, 'paid');
});

test('a voided bill drops off the QuickBooks payment and the rest stay', () => {
  const rebuilt = rebuildBillPaymentLines(
    [
      { Amount: 100, LinkedTxn: [{ TxnId: 'a', TxnType: 'Bill' }] },
      { Amount: 50, LinkedTxn: [{ TxnId: 'b', TxnType: 'Bill' }] }
    ],
    new Map([
      ['a', 0],
      ['b', 20]
    ])
  );
  assert.equal(rebuilt.total, 20);
  assert.equal(rebuilt.lines.length, 1);
  assert.equal(rebuilt.lines[0].Amount, 20);
});
