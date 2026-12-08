import assert from 'node:assert/strict';
import test from 'node:test';
import { applyContainerWeights, runReportTool, truckEquipment, type ReportLedger } from './reportTools.ts';

const ledger: ReportLedger = {
  orders: [
    {
      orderNumber: '1',
      customer: 'A',
      date: '2026-10-28',
      status: 'loading',
      truck: 'North',
      loadingDate: '2026-10-28',
      items: [
        { plant: 'Oak', size: '#15', qty: 2, loaded: 2, pulled: 2, weightLbs: 40 },
        { plant: 'Fern', size: 'tray', qty: 5, loaded: 1, pulled: 1, weightLbs: null }
      ]
    },
    {
      orderNumber: '2',
      customer: 'B',
      date: '2026-10-28',
      status: 'completed',
      truck: 'South',
      loadingDate: '2026-10-28',
      items: [{ plant: 'Maple', size: '#3', qty: 4, loaded: 3, pulled: 4, weightLbs: 10 }]
    },
    {
      orderNumber: '3',
      customer: 'C',
      date: '2026-10-27',
      status: 'completed',
      truck: 'West',
      loadingDate: '2026-10-27',
      items: [{ plant: 'Pine', size: '#7', qty: 1, loaded: 1, pulled: 1, weightLbs: 100 }]
    }
  ],
  trucks: [
    { name: 'North', status: 'loading', loadingDate: '2026-10-28', orderNumbers: ['1'] },
    { name: 'South', status: 'completed', loadingDate: '2026-10-28', orderNumbers: ['2'] },
    { name: 'West', status: 'completed', loadingDate: '2026-10-27', orderNumbers: ['3'] }
  ]
};

test('pounds loaded add across every truck on that day', () => {
  const result = runReportTool(ledger, 'query_trucks', {
    loadingFrom: '2026-10-28',
    loadingTo: '2026-10-28',
    groupBy: 'truck'
  }) as {
    count: number;
    totals: { loadedLbs: number; orderLbs: number; unweightedLoadedQty: number };
    rows: Array<{ key: string; loadedLbs: number }>;
  };

  assert.equal(result.count, 2);
  assert.equal(result.totals.loadedLbs, 110);
  assert.equal(result.totals.orderLbs, 120);
  assert.equal(result.totals.unweightedLoadedQty, 1);
  assert.deepEqual(
    result.rows.map((row) => [row.key, row.loadedLbs]),
    [
      ['North', 80],
      ['South', 30]
    ]
  );
});

test('container weights are matched by size label', () => {
  const stamped = applyContainerWeights(
    {
      orders: [
        {
          orderNumber: '1',
          customer: 'A',
          date: '2026-10-28',
          status: 'loading',
          items: [{ plant: 'Oak', size: '#15', qty: 1, loaded: 1, pulled: 1 }]
        }
      ]
    },
    [{ id: '15_gallon', label: '#15', weightLbs: 45 }]
  );
  assert.equal(stamped.orders?.[0].items[0].weightLbs, 45);
});

test('order query uses the same loaded pounds for a loading day', () => {
  const result = runReportTool(ledger, 'query_orders', {
    loadingFrom: '2026-10-28',
    loadingTo: '2026-10-28'
  }) as { totals: { loadedLbs: number; unweightedLoadedQty: number } };

  assert.equal(result.totals.loadedLbs, 110);
  assert.equal(result.totals.unweightedLoadedQty, 1);
});

test('a week of trucks counts semis and box trucks and lists each city once', () => {
  assert.equal(truckEquipment("26' Box"), 'box');
  assert.equal(truckEquipment("53' Semi"), 'semi');
  assert.equal(truckEquipment("53' Refer"), 'semi');
  assert.equal(truckEquipment('Semi Flatbed'), 'semi');
  assert.equal(truckEquipment("28' Gooseneck"), 'other');
  assert.equal(truckEquipment('Direct ship'), 'other');
  assert.equal(truckEquipment(''), 'untyped');

  const week: ReportLedger = {
    trucks: [
      {
        name: 'Green Trade',
        status: 'completed',
        loadingDate: '2026-12-07',
        truckType: "26' Box",
        orderNumbers: ['10', '11'],
        cities: ['Jasper, GA', 'Milton, GA'],
        stops: [
          { customer: 'SiteOne', city: 'Jasper, GA' },
          { customer: 'Creech', city: 'Milton, GA' }
        ]
      },
      {
        name: 'Atlanta',
        status: 'completed',
        loadingDate: '2026-12-08',
        truckType: "53' Semi",
        orderNumbers: [],
        cities: ['Atlanta, GA']
      },
      {
        name: 'Refer',
        status: 'loading',
        loadingDate: '2026-12-08',
        truckType: "53' Refer",
        orderNumbers: [],
        cities: ['Birmingham, AL']
      },
      {
        name: 'Flatbed',
        status: 'completed',
        loadingDate: '2026-12-06',
        truckType: 'Semi Flatbed',
        orderNumbers: [],
        cities: ['Dallas, TX']
      },
      {
        name: 'Gooseneck',
        status: 'completed',
        loadingDate: '2026-12-09',
        truckType: "28' Gooseneck",
        orderNumbers: [],
        cities: ['Houston, TX']
      },
      {
        name: 'Last week',
        status: 'completed',
        loadingDate: '2026-11-30',
        truckType: "26' Box",
        orderNumbers: [],
        cities: ['Mobile, AL']
      }
    ]
  };

  const result = runReportTool(week, 'query_trucks', {
    loadingFrom: '2026-12-06',
    loadingTo: '2026-12-12',
    groupBy: 'equipment'
  }) as {
    count: number;
    totals: {
      semiCount: number;
      boxCount: number;
      otherCount: number;
      untypedCount: number;
      cities: string[];
    };
    rows: Array<{ key: string; truckCount: number }>;
    trucks: Array<{ name: string; cities: string[] }>;
  };

  assert.equal(result.count, 5);
  assert.equal(result.totals.semiCount, 3);
  assert.equal(result.totals.boxCount, 1);
  assert.equal(result.totals.otherCount, 1);
  assert.equal(result.totals.untypedCount, 0);
  assert.deepEqual(
    [...result.totals.cities].sort(),
    ['Atlanta, GA', 'Birmingham, AL', 'Dallas, TX', 'Houston, TX', 'Jasper, GA', 'Milton, GA']
  );
  assert.deepEqual(
    result.rows.map((row) => [row.key, row.truckCount]).sort(),
    [
      ['box', 1],
      ['other', 1],
      ['semi', 3]
    ]
  );
  const green = result.trucks.find((truck) => truck.name === 'Green Trade');
  assert.deepEqual(green?.cities, ['Jasper, GA', 'Milton, GA']);

  const cities = runReportTool(week, 'query_trucks', {
    loadingFrom: '2026-12-06',
    loadingTo: '2026-12-12',
    groupBy: 'city'
  }) as { rows: Array<{ key: string; truckCount: number }> };
  const jasper = cities.rows.find((row) => row.key === 'Jasper, GA');
  const milton = cities.rows.find((row) => row.key === 'Milton, GA');
  assert.equal(jasper?.truckCount, 1);
  assert.equal(milton?.truckCount, 1);
});
