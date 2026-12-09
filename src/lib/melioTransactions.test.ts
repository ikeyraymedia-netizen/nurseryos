import assert from 'node:assert/strict';
import test from 'node:test';
import {
  melioPaymentFromApi,
  melioTransactionsFromBills,
  mergeMelioTransactions
} from './melioTransactions.ts';

test('a Melio payment is stored in cents and shown in dollars', () => {
  const row = melioPaymentFromApi({
    id: 'pay_1',
    status: 'completed',
    amount: 2000000,
    fees: [{ amount: 250 }],
    createdAt: '2026-12-08T15:00:00.000Z',
    deductionDate: '2026-12-08',
    deliveryDate: '2026-12-10',
    noteToSelf: 'NurseryOS Bills BILL-1968',
    failureReason: { message: 'nope', code: 'R01_INSUFFICIENT_FUNDS' }
  });
  assert.equal(row?.amount, 20000);
  assert.equal(row?.fee, 2.5);
  assert.equal(row?.note, 'NurseryOS Bills BILL-1968');
  assert.equal(row?.failure, 'nope');
  assert.equal(row?.deliveryDate, '2026-12-10');
});

test('bills that share a Melio payment become one row', () => {
  const rows = melioTransactionsFromBills([
    {
      melioPaymentId: 'pay_1',
      vendorName: 'RPM Logistics',
      billNumber: 'BILL-1',
      vendorInvoiceNumber: '1043',
      grandTotal: 100,
      amountPaid: 0,
      status: 'payment_pending'
    },
    {
      melioPaymentId: 'pay_1',
      vendorName: 'RPM Logistics',
      billNumber: 'BILL-2',
      grandTotal: 40,
      amountPaid: 0
    }
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].amount, 140);
  assert.deepEqual(
    rows[0].bills.map((bill) => bill.billNumber),
    ['BILL-1', 'BILL-2']
  );
});

test('the Melio list keeps the vendor from the bill', () => {
  const merged = mergeMelioTransactions(
    [
      {
        id: 'pay_1',
        status: 'completed',
        amount: 140,
        fee: 1,
        createdAt: '2026-12-09T00:00:00.000Z',
        deductionDate: '2026-12-09',
        deliveryDate: '2026-12-11',
        note: 'NurseryOS',
        failure: '',
        vendorName: '',
        bills: []
      }
    ],
    melioTransactionsFromBills([
      {
        melioPaymentId: 'pay_1',
        vendorName: 'RPM Logistics',
        billNumber: 'BILL-1968',
        vendorInvoiceNumber: '1043',
        grandTotal: 140
      }
    ])
  );
  assert.equal(merged.length, 1);
  assert.equal(merged[0].vendorName, 'RPM Logistics');
  assert.equal(merged[0].amount, 140);
  assert.equal(merged[0].fee, 1);
  assert.equal(merged[0].bills[0].vendorInvoiceNumber, '1043');
});
