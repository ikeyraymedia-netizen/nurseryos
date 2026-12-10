import assert from 'node:assert/strict';
import test from 'node:test';
import { sageGuideFor, sageHowToDraft, sageQuestionIsHowTo, sageRefused, type SageAccess } from './sageGuide.ts';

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
  team: false,
  pricing: false,
  cost: false,
  profit: false,
  payments: false,
  quickbooks: false,
  retail: false,
  weights: false,
  textVendors: false
};

test('a loader or supervisor guide does not teach revenue', () => {
  const loader = sageGuideFor({
    ...none,
    orders: true,
    trucks: true,
    tasks: true,
    textVendors: true
  });
  assert.match(loader, /pulled|loaded/i);
  assert.match(loader, /Open Trucks/);
  assert.doesNotMatch(loader, /Build truck/i);
  assert.doesNotMatch(loader, /Send Invoice/);
  assert.doesNotMatch(loader, /Mark as paid/);
  assert.doesNotMatch(loader, /Mark paid/);
  assert.doesNotMatch(loader, /Use this rate/);
  assert.doesNotMatch(loader, /Open Reports/);
  assert.match(loader, /not available on this account/);

  const supervisor = sageGuideFor({
    ...none,
    orders: true,
    trucks: true,
    buildTrucks: true,
    inventory: true,
    bol: true,
    tasks: true,
    cost: true,
    textVendors: true
  });
  assert.match(supervisor, /Build truck/i);
  assert.match(supervisor, /Use this rate/);
  assert.doesNotMatch(supervisor, /Send Invoice/);
  assert.doesNotMatch(supervisor, /Mark as paid/);
  assert.doesNotMatch(supervisor, /Mark paid/);
  assert.match(supervisor, /Do not answer revenue/);
});

test('an owner guide is the whole product, including invoices and sales', () => {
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
    team: true,
    pricing: true,
    cost: true,
    profit: true,
    payments: true,
    quickbooks: true,
    retail: true,
    weights: true,
    textVendors: true
  });
  assert.match(owner, /Invoices/);
  assert.match(owner, /Purchasing/);
  assert.match(owner, /Reports/);
  assert.match(owner, /Build truck/i);
  assert.match(owner, /Use this rate/);
  assert.doesNotMatch(owner, /Do not answer revenue/);
  assert.doesNotMatch(owner, /do not know that step/i);
});

test('a customer check question pulls the invoice screen, not a written script', () => {
  const asked = 'when I receive a check from a customer how do I mark it as paid?';
  assert.equal(sageQuestionIsHowTo(asked), true);
  assert.equal(sageQuestionIsHowTo('how much revenue did we do this month'), false);
  const owner = sageGuideFor(
    {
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
      team: true,
      pricing: true,
      cost: true,
      profit: true,
      payments: true,
      quickbooks: true,
      retail: true,
      weights: true,
      textVendors: true
    },
    asked
  );
  assert.match(owner, /Mark as paid/);
  assert.match(owner, /Check number/);
  assert.match(owner, /Invoices/);
  const draft = sageHowToDraft(
    {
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
      team: true,
      pricing: true,
      cost: true,
      profit: true,
      payments: true,
      quickbooks: true,
      retail: true,
      weights: true,
      textVendors: true
    },
    asked
  );
  assert.match(draft, /Mark as paid/);
  assert.match(draft, /Check number/);
  assert.match(draft, /Tap Mark as paid/);
  assert.match(draft, /Estimates, Invoices & Credits/);
  const bill = sageHowToDraft(
    {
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
      team: true,
      pricing: true,
      cost: true,
      profit: true,
      payments: true,
      quickbooks: true,
      retail: true,
      weights: true,
      textVendors: true
    },
    'how do I mark a vendor bill paid?'
  );
  assert.match(bill, /Mark paid/);
  assert.match(bill, /vendor payments/);
  assert.equal(sageRefused('I do not know that step.'), true);
  assert.equal(
    sageHowToDraft({ ...none, orders: true, trucks: true, tasks: true }, asked),
    'That is not available on this account.'
  );
  const loader = sageGuideFor(
    {
      ...none,
      orders: true,
      trucks: true,
      tasks: true
    },
    asked
  );
  assert.doesNotMatch(loader, /Mark as paid/);
  assert.doesNotMatch(loader, /Check number/);
  assert.match(loader, /not available on this account/);
});
