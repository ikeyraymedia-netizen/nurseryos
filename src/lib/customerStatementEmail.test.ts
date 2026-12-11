import test from 'node:test';
import assert from 'node:assert/strict';
import { Customer, CustomerDocument } from '../types';
import {
  buildCustomerStatementEmailHtml,
  buildCustomerStatementEmailText,
  buildCustomerStatementModel,
  statementWithSelectedLines,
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

test('a credit already placed on an invoice is not counted again on the statement', () => {
  const model = buildCustomerStatementModel({
    customer: customer(),
    documents: [
      invoice({
        id: 'inv-1',
        documentNumber: '4001',
        grandTotal: 100,
        creditApplications: [
          {
            id: 'app-1',
            creditMemoId: 'credit-1',
            creditMemoNumber: 'CM-1',
            invoiceId: 'inv-1',
            invoiceNumber: '4001',
            amount: 40,
            appliedAt: '2026-12-02T00:00:00.000Z'
          }
        ]
      }),
      invoice({
        id: 'credit-1',
        type: 'credit_memo',
        documentNumber: 'CM-1',
        grandTotal: 40,
        creditApplications: [
          {
            id: 'app-1',
            creditMemoId: 'credit-1',
            creditMemoNumber: 'CM-1',
            invoiceId: 'inv-1',
            invoiceNumber: '4001',
            amount: 40,
            appliedAt: '2026-12-02T00:00:00.000Z'
          }
        ]
      })
    ]
  });
  assert.equal(model.creditsTotal, 0);
  assert.equal(model.lines.some((line) => line.id === 'credit-1'), false);
  const invoiceLine = model.lines.find((line) => line.id === 'inv-1');
  assert.equal(invoiceLine?.amount, 60);
});

test('emailing a statement can keep only the invoices that were checked', () => {
  const model = buildCustomerStatementModel({
    customer: customer(),
    documents: [
      invoice({ id: 'inv-1', documentNumber: '4001', grandTotal: 100 }),
      invoice({ id: 'inv-2', documentNumber: '4002', grandTotal: 40, dueDate: '2020-01-01' })
    ]
  });
  const selected = statementWithSelectedLines(model, new Set(['inv-2']));
  assert.deepEqual(
    selected.lines.map((line) => line.documentNumber),
    ['4002']
  );
  assert.equal(selected.invoicesOpen, 40);
  assert.equal(selected.totalDue, 40);
  assert.equal(selected.totalPastDue, 40);
  const text = buildCustomerStatementEmailText({ nurseryName: 'Bayou', statement: selected });
  assert.match(text, /4002/);
  assert.doesNotMatch(text, /4001/);
});

test('a partial email shows every open invoice and checks only the ones included', () => {
  const model = buildCustomerStatementModel({
    customer: customer(),
    documents: [
      invoice({ id: 'inv-1', documentNumber: '4001', grandTotal: 100 }),
      invoice({ id: 'inv-2', documentNumber: '4002', grandTotal: 40 })
    ]
  });
  const selected = withStatementPayUrls(statementWithSelectedLines(model, new Set(['inv-2'])), {
    'inv-2': 'https://nurseryos.app/pay/only-4002'
  });
  const selection = {
    lines: model.lines,
    includedIds: new Set(['inv-2']),
    note: 'Checked invoices only.',
    amountDueLabel: 'Amount due (checked only)'
  };
  const text = buildCustomerStatementEmailText({
    nurseryName: 'Bayou',
    statement: selected,
    selection
  });
  assert.match(text, /Checked invoices only/);
  assert.match(text, /\[x\].*4002/);
  assert.match(text, /\[ \].*4001/);
  assert.match(text, /not included/);
  assert.match(text, /https:\/\/nurseryos\.app\/pay\/only-4002/);
  assert.match(text, /Amount due \(checked only\): \$40\.00/);
  const html = buildCustomerStatementEmailHtml({
    nurseryName: 'Bayou',
    statement: selected,
    selection
  });
  assert.match(html, /Checked invoices only/);
  assert.match(html, /&#9745;/);
  assert.match(html, /&#9744;/);
  const row4001 = html.split('<tr').find((chunk) => chunk.includes('4001'));
  const row4002 = html.split('<tr').find((chunk) => chunk.includes('4002'));
  assert.ok(row4001 && row4002);
  assert.match(row4001, /Not included/);
  assert.doesNotMatch(row4001, /only-4002/);
  assert.match(row4002, /only-4002/);
});
