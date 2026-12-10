import assert from 'node:assert/strict';
import test from 'node:test';
import { sageGuideFor, type SageAccess } from './sageGuide.ts';

const none: SageAccess = {
  orders: false,
  uploadOrders: false,
  trucks: false,
  buildTrucks: false,
  invoices: false,
  customers: false,
  inventory: false,
  bills: false,
  bol: false,
  reports: false,
  tasks: false,
  team: false
};

test('a loader or supervisor guide does not teach revenue', () => {
  const loader = sageGuideFor({
    ...none,
    orders: true,
    trucks: true,
    tasks: true
  });
  assert.match(loader, /mark each plant pulled and loaded/);
  assert.match(loader, /Open Trucks/);
  assert.doesNotMatch(loader, /Build truck/);
  assert.doesNotMatch(loader, /Send Invoice/);
  assert.doesNotMatch(loader, /Mark as paid/);
  assert.doesNotMatch(loader, /Mark paid/);
  assert.doesNotMatch(loader, /Sales,/);
  assert.match(loader, /Do not answer revenue/);

  const supervisor = sageGuideFor({
    ...none,
    orders: true,
    uploadOrders: false,
    trucks: true,
    buildTrucks: true,
    inventory: true,
    bol: true,
    tasks: true
  });
  assert.match(supervisor, /Build truck/);
  assert.doesNotMatch(supervisor, /Send Invoice/);
  assert.doesNotMatch(supervisor, /Mark as paid/);
  assert.doesNotMatch(supervisor, /Mark paid/);
  assert.match(supervisor, /Do not answer revenue/);
});

test('an owner guide includes invoices, bills, and sales', () => {
  const owner = sageGuideFor({
    orders: true,
    uploadOrders: true,
    trucks: true,
    buildTrucks: true,
    invoices: true,
    customers: true,
    inventory: true,
    bills: true,
    bol: true,
    reports: true,
    tasks: true,
    team: true
  });
  assert.match(owner, /Send Invoice/);
  assert.match(owner, /Due on Receipt/);
  assert.match(owner, /Mark as paid/);
  assert.match(owner, /balance due/);
  assert.match(owner, /Edit payment/);
  assert.match(owner, /vendor bill/);
  assert.match(owner, /Sales, Accounting/);
  assert.doesNotMatch(owner, /Do not answer revenue/);
});
