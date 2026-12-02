import test from 'node:test';
import assert from 'node:assert/strict';
import { Customer, CustomerDocument } from '../types';
import {
  buildCustomerStatementEmailHtml,
  buildCustomerStatementEmailText,
  buildCustomerStatementModel,
  withStatementPayUrls
} from './customerStatementEmail';

function customer(): Customer {
  return {
    id: 'cust-1',
    name: 'SiteOne',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z'
  };
}

function invoice(partial: Partial<CustomerDocument> & Pick<CustomerDocument, 'id'>): CustomerDocument {
  return {
    customerId: 'cust-1',
    customerName: 'SiteOne',
    type: 'invoice',
    documentNumber: partial.id,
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

test('a statement puts a pay link on each open invoice', () => {
  const model = buildCustomerStatementModel({
    customer: customer(),
    documents: [
      invoice({ id: 'inv-1', documentNumber: '4001' }),
      invoice({
        id: 'credit-1',
        type: 'credit_memo',
        documentNumber: 'CM-1',
        grandTotal: 10
      })
    ]
  });
  const linked = withStatementPayUrls(model, {
    'inv-1': 'https://nurseryos.app/pay/abc123',
    'credit-1': 'https://nurseryos.app/pay/should-not-appear'
  });
  const invoiceLine = linked.lines.find((line) => line.id === 'inv-1');
  const creditLine = linked.lines.find((line) => line.id === 'credit-1');
  assert.equal(invoiceLine?.payUrl, 'https://nurseryos.app/pay/abc123');
  assert.equal(creditLine?.payUrl, undefined);

  const text = buildCustomerStatementEmailText({ nurseryName: 'Bayou', statement: linked });
  const html = buildCustomerStatementEmailHtml({ nurseryName: 'Bayou', statement: linked });
  assert.match(text, /4001[\s\S]*Pay: https:\/\/nurseryos\.app\/pay\/abc123/);
  assert.match(html, /href="https:\/\/nurseryos\.app\/pay\/abc123"/);
  assert.doesNotMatch(text, /should-not-appear/);
  assert.doesNotMatch(html, /should-not-appear/);
  assert.match(text, /pays that invoice only/);
});
