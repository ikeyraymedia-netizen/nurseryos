import test from 'node:test';
import assert from 'node:assert/strict';
import { melioRecipientNote } from './melioPaymentNote';

test('a Melio payment note uses the vendor invoice number, not the generated bill number', () => {
  assert.equal(
    melioRecipientNote([
      { billNumber: 'BILL-2227', vendorInvoiceNumber: '12260221' },
      { billNumber: 'BILL-2226', vendorInvoiceNumber: '12259901' },
      { billNumber: 'BILL-2225', vendorInvoiceNumber: '12258800' }
    ]),
    '12260221, 12259901, 12258800'
  );
});

test('a bill with no vendor invoice number falls back to the NurseryOS bill number', () => {
  assert.equal(
    melioRecipientNote([{ billNumber: 'BILL-10' }, { billNumber: 'BILL-11', vendorInvoiceNumber: '99' }]),
    'BILL-10, 99'
  );
});
