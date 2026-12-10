import assert from 'node:assert/strict';
import test from 'node:test';
import { sageAnswerAll, sageOrdersAnswer, type ReportLedger } from './reportTools.ts';

const ledger: ReportLedger = {
  orders: [
    {
      orderNumber: '100',
      customer: 'Building Exteriors',
      date: '2026-11-02',
      status: 'loading',
      loadingDate: '2026-12-08',
      items: [
        { plant: "Ilex glabra 'Wintergreen'", size: '#3', qty: 40, loaded: 0, pulled: 0 },
        { plant: 'Loropetalum', size: '#3', qty: 10, loaded: 0, pulled: 0 }
      ]
    },
    {
      orderNumber: '101',
      customer: 'Custom Lawn Care',
      date: '2026-12-09',
      status: 'pending',
      loadingDate: null,
      items: [{ plant: 'Wintergreen Boxwood', size: '#7', qty: 12, loaded: 0, pulled: 0 }]
    },
    {
      orderNumber: '102',
      customer: 'Old Order',
      date: '2026-10-01',
      status: 'completed',
      loadingDate: '2026-10-02',
      items: [{ plant: 'Wintergreen', size: '#3', qty: 5, loaded: 5, pulled: 5 }]
    }
  ]
};

test('who had wintergreen this week lists those customers', () => {
  const answer = sageOrdersAnswer(ledger, 'who had wintergreen on orders this week', '2026-12-10');
  assert.ok(answer);
  assert.match(answer!, /Building Exteriors \(40\)/);
  assert.match(answer!, /Custom Lawn Care \(12\)/);
  assert.doesNotMatch(answer!, /Old Order/);
  assert.doesNotMatch(answer!, /could not answer/i);
});

test('a how-to is not an order lookup', () => {
  assert.equal(sageOrdersAnswer(ledger, 'how do I mark an invoice as paid', '2026-12-10'), null);
});

test('sage answers trucks, sales, and a plant search without a model', () => {
  const records: ReportLedger = {
    ...ledger,
    trucks: [
      {
        name: 'MS Box Truck',
        status: 'loading',
        loadingDate: '2026-12-10',
        truckType: "26' Box",
        orderNumbers: ['100'],
        cities: ['Macon']
      },
      {
        name: 'Done Truck',
        status: 'completed',
        loadingDate: '2026-12-10',
        orderNumbers: [],
        cities: ['Atlanta']
      },
      {
        name: 'Old Pending',
        status: 'pending',
        loadingDate: '2026-11-01',
        orderNumbers: [],
        cities: ['Savannah']
      }
    ],
    documents: [
      {
        type: 'invoice',
        number: '500',
        customer: 'Building Exteriors',
        date: '2026-12-04',
        subtotal: 1000,
        tax: 0,
        freight: 0,
        discount: 0,
        total: 1000,
        lines: [{ plant: 'Loropetalum', size: '#3', qty: 10, price: 100 }]
      }
    ],
    inventory: [{ plant: 'Wintergreen Boxwood', size: '#3', qty: 80 }]
  };
  const trucks = sageAnswerAll(records, 'which trucks are still loading', '2026-12-10');
  assert.match(trucks || '', /MS Box Truck/);
  assert.doesNotMatch(trucks || '', /Done Truck/);
  assert.doesNotMatch(trucks || '', /Old Pending/);
  const sales = sageAnswerAll(records, 'sales for this month', '2026-12-10', { sales: true });
  assert.match(sales || '', /\$1,000\.00/);
  assert.match(sales || '', /Building Exteriors/);
  assert.equal(
    sageAnswerAll(records, 'what are sales this month', '2026-12-10', { sales: false }),
    'Sales are not on this account.'
  );
  const stock = sageAnswerAll(records, 'what wintergreen is on hand', '2026-12-10');
  assert.match(stock || '', /Wintergreen Boxwood/);
  assert.match(stock || '', /80/);
});
