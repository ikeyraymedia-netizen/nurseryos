import assert from 'node:assert/strict';
import test from 'node:test';
import { attachInvoiceOpenPaths, invoiceOpenPath, splitInvoiceAnswer } from './invoiceLinks.ts';

const docs = [
  { id: 'doc-4107', number: '4107' },
  { id: 'doc-old', number: '46340235' }
];

test('an invoice mention gets an open path', () => {
  const text = attachInvoiceOpenPaths('Invoice 4107 is unpaid. Also 46340235.', docs);
  assert.match(text, /Invoice 4107 \(\/\?tab=customers&invoice=doc-4107\)/);
  assert.match(text, /46340235 \(\/\?tab=customers&invoice=doc-old\)/);
  const again = attachInvoiceOpenPaths(text, docs);
  assert.equal(again, text);
});

test('a sales total does not turn a year or a dollar amount into an invoice', () => {
  const text = attachInvoiceOpenPaths('Sales were $4,107.00 in 2026 across 8 invoices.', [
    { id: 'doc-year', number: '2026' },
    { id: 'doc-money', number: '4107' }
  ]);
  assert.equal(text.includes('invoice='), false);
});

test('two invoices with the same number are not linked', () => {
  const text = attachInvoiceOpenPaths('Invoice 4107 is unpaid.', [
    { id: 'a', number: '4107' },
    { id: 'b', number: '4107' }
  ]);
  assert.equal(text, 'Invoice 4107 is unpaid.');
});

test('the open path splits out as a link', () => {
  const parts = splitInvoiceAnswer(
    `Invoice 4107 (${invoiceOpenPath('doc-4107')}) is unpaid.`
  );
  assert.deepEqual(
    parts.map((part) => part.kind),
    ['text', 'link', 'text']
  );
  const link = parts[1];
  assert.equal(link.kind, 'link');
  if (link.kind === 'link') {
    assert.equal(link.id, 'doc-4107');
    assert.equal(link.href, '/?tab=customers&invoice=doc-4107');
  }
});
