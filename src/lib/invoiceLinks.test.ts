import assert from 'node:assert/strict';
import test from 'node:test';
import {
  attachInvoiceOpenPaths,
  invoiceOpenPath,
  listOrdersMissingCost,
  splitInvoiceAnswer
} from './invoiceLinks.ts';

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
    assert.equal(link.target, 'invoice');
  }
});

test('orders missing a cost stay listed without a dollar amount', () => {
  const rows = listOrdersMissingCost(
    [
      {
        id: 'order-priced',
        orderNumber: '100',
        customerName: 'Priced',
        dateCreated: '2026-12-02',
        items: [{ plantName: 'Maple', containerSize: '#3', quantity: 4, unitCost: 12 }]
      },
      {
        id: 'order-blank',
        orderNumber: '200',
        customerName: 'Blank',
        dateCreated: '2026-12-01',
        truckId: 'truck-1',
        items: [
          { plantName: 'Oak', containerSize: '#15', quantity: 2, unitCost: 0 },
          { plantName: 'Holly', quantity: 0 }
        ]
      },
      {
        id: 'order-newer',
        orderNumber: '300',
        customerName: 'Newer',
        dateCreated: '2026-12-10',
        items: [{ plantName: 'Abelia', containerSize: '#3', quantity: 1 }]
      }
    ],
    new Map([['truck-1', 'Truck A']])
  );
  assert.deepEqual(
    rows.map((row) => row.id),
    ['order-newer', 'order-blank']
  );
  assert.equal(rows[1].truck, 'Truck A');
  assert.deepEqual(rows[1].plants, ['Oak #15']);
  assert.equal(JSON.stringify(rows).includes('order-priced'), false);
});

test('an order path opens the order', () => {
  const parts = splitInvoiceAnswer('Order 100 (/?tab=orders&order=order-100)');
  const link = parts.find((part) => part.kind === 'link');
  assert.equal(link?.kind, 'link');
  if (link?.kind === 'link') {
    assert.equal(link.id, 'order-100');
    assert.equal(link.target, 'order');
  }
});
