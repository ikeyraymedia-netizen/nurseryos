import test from 'node:test';
import assert from 'node:assert/strict';
import { CustomerDocument } from '../types';
import { invoiceLifecycle, invoiceOpenedMark } from './invoiceStatus';

function invoice(partial: Partial<CustomerDocument> = {}): CustomerDocument {
  return {
    id: 'doc-1',
    customerId: 'c',
    customerName: 'SiteOne',
    type: 'invoice',
    documentNumber: '4001',
    documentDate: '2026-12-01',
    billToName: 'SiteOne',
    items: [],
    subtotal: 100,
    salesTax: 0,
    grandTotal: 100,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    paymentStatus: 'unpaid',
    ...partial
  };
}

test('invoice status moves from sent to viewed to processing to paid', () => {
  assert.equal(invoiceLifecycle(invoice()), 'unpaid');
  assert.equal(invoiceLifecycle(invoice({ emailSentAt: '2026-12-01T12:00:00.000Z' })), 'sent');
  assert.equal(
    invoiceLifecycle(
      invoice({ emailSentAt: '2026-12-01T12:00:00.000Z', viewedAt: '2026-12-01T15:00:00.000Z' })
    ),
    'viewed'
  );
  assert.equal(
    invoiceLifecycle(
      invoice({
        emailSentAt: '2026-12-01T12:00:00.000Z',
        viewedAt: '2026-12-01T15:00:00.000Z',
        paymentStatus: 'pending'
      })
    ),
    'processing'
  );
  assert.equal(
    invoiceLifecycle(
      invoice({
        viewedAt: '2026-12-01T15:00:00.000Z',
        paymentStatus: 'paid',
        stripePaidAmountCents: 10000
      })
    ),
    'paid'
  );
});

test('a partial payment keeps the viewed mark beside the balance', () => {
  const doc = invoice({
    emailSentAt: '2026-12-01T12:00:00.000Z',
    viewedAt: '2026-12-01T15:00:00.000Z',
    stripePaidAmountCents: 4000
  });
  assert.equal(invoiceLifecycle(doc), 'partial');
  assert.equal(invoiceOpenedMark(doc), 'viewed');
  assert.equal(invoiceOpenedMark(invoice({ emailSentAt: '2026-12-01T12:00:00.000Z' })), null);
});
