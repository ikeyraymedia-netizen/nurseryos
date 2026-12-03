import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addressFromCustomerNote,
  parseCsvCustomers,
  splitCombinedBillShipAddress
} from './customers';

test('pay to and ship to columns land in bill-to and ship-to', () => {
  const csv = [
    'Customer,Email,Phone,Pay To,Ship To',
    'Acme Lawn,"a@acme.com",555-0100,"PO Box 9, Jena, LA","123 Dock St, Jena, LA"'
  ].join('\n');
  const [row] = parseCsvCustomers(csv);
  assert.equal(row.billingAddress, 'PO Box 9, Jena, LA');
  assert.equal(row.shippingAddress, '123 Dock St, Jena, LA');
  assert.equal(row.notes, undefined);
});

test('a blank ship to stays blank instead of copying pay to', () => {
  const csv = ['Name,Email,Phone,Pay To,Ship To', 'Acme,a@acme.com,555,"PO Box 9",'].join('\n');
  const [row] = parseCsvCustomers(csv);
  assert.equal(row.billingAddress, 'PO Box 9');
  assert.equal(row.shippingAddress, undefined);
});

test('bill and ship text saved as a note is not kept as a note', () => {
  const csv = [
    'Name,Email,Phone,Notes',
    'Acme,a@acme.com,555,"Bill: 1 Main St Jena LA | Ship: 2 Oak Ave Jena LA"'
  ].join('\n');
  const [row] = parseCsvCustomers(csv);
  assert.equal(row.billingAddress, '1 Main St Jena LA');
  assert.equal(row.shippingAddress, '2 Oak Ave Jena LA');
  assert.equal(row.notes, undefined);
});

test('a real note stays a note', () => {
  const csv = ['Name,Email,Phone,Notes', 'Acme,a@acme.com,555,"Call before delivery"'].join('\n');
  const [row] = parseCsvCustomers(csv);
  assert.equal(row.notes, 'Call before delivery');
});

test('pay to label splits the same way as bill', () => {
  const split = splitCombinedBillShipAddress('Pay to: 9 Box St | Ship to: 4 Yard Rd');
  assert.deepEqual(split, { billingAddress: '9 Box St', shippingAddress: '4 Yard Rd' });
  const onlyBill = addressFromCustomerNote('Bill: 650 Stephenson Hwy. Troy, MI 48071');
  assert.equal(onlyBill.isAddressNote, true);
  assert.equal(onlyBill.billingAddress, '650 Stephenson Hwy. Troy, MI 48071');
  assert.equal(addressFromCustomerNote('Bill:  | Ship: ').isAddressNote, true);
});
