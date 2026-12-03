import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addressFromCustomerNote,
  parseCsvCustomers,
  parseCustomerUpload,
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

test('quickbooks bill-to and ship-to lines join into the address fields', () => {
  const csv = [
    'Customer,Company,Customer Type,Main Email,Main Phone,Alt. Phone,Bill to 1,Bill to 2,Bill to 3,Ship to 1,Ship to 2,Active Status',
    'Acme Lawn,Acme LLC,Wholesale,a@acme.com,555-0100,555-0199,100 Farm Rd,"Jena, LA",71342,200 Dock St,"Alexandria, LA",Active',
    'Old Farm,Old Farm,Retail,old@farm.com,555-0111,555-0112,1 Old Rd,Town,00000,1 Old Rd,Town,Inactive',
    'Acme Lawn:Front gate,Acme LLC,Wholesale,job@acme.com,555-0101,,100 Farm Rd,"Jena, LA",71342,100 Farm Rd,"Jena, LA",Active'
  ].join('\n');
  const rows = parseCsvCustomers(csv);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, 'Acme Lawn');
  assert.equal(rows[0].contactEmail, 'a@acme.com');
  assert.equal(rows[0].phone, '555-0100');
  assert.equal(rows[0].billingAddress, '100 Farm Rd\nJena, LA\n71342');
  assert.equal(rows[0].shippingAddress, '200 Dock St\nAlexandria, LA');
});

test('quickbooks street city state and zip become one bill-to address', () => {
  const csv = [
    'Customer,Email,Phone,Street Address,City,State,Zip',
    'Acme,a@acme.com,555,100 Farm Rd,Jena,LA,71342'
  ].join('\n');
  const [row] = parseCsvCustomers(csv);
  assert.equal(row.name, 'Acme');
  assert.equal(row.billingAddress, '100 Farm Rd\nJena, LA 71342');
  assert.equal(row.shippingAddress, '100 Farm Rd\nJena, LA 71342');
});

test('a quickbooks excel file and a utf-16 csv both read as customers', async () => {
  const XLSX = await import('xlsx');
  const sheet = XLSX.utils.aoa_to_sheet([
    ['Customer', 'Main Email', 'Main Phone', 'Bill to', 'Ship to'],
    ['Pine Nursery', 'pine@example.com', '555-0142', '9 Box St', '4 Yard Rd']
  ]);
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, sheet, 'Customers');
  const buffer = XLSX.write(book, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
  const [fromExcel] = await parseCustomerUpload(buffer, 'customers.xlsx');
  assert.equal(fromExcel.name, 'Pine Nursery');
  assert.equal(fromExcel.contactEmail, 'pine@example.com');
  assert.equal(fromExcel.billingAddress, '9 Box St');
  assert.equal(fromExcel.shippingAddress, '4 Yard Rd');

  const csv = 'Customer,Email,Phone\nOak Grove,oak@example.com,555-0177\n';
  const utf16 = new Uint8Array(csv.length * 2 + 2);
  utf16[0] = 0xff;
  utf16[1] = 0xfe;
  for (let i = 0; i < csv.length; i += 1) utf16[2 + i * 2] = csv.charCodeAt(i);
  const [fromUtf16] = await parseCustomerUpload(utf16.buffer, 'customers.csv');
  assert.equal(fromUtf16.name, 'Oak Grove');
  assert.equal(fromUtf16.phone, '555-0177');
});

test('binary junk is not imported as a customer', () => {
  const csv = ['Customer,Email,Phone', 'Acme,a@acme.com,555', '\u0000\u0001\u0002\uFFFD,\u0000,\u0001'].join(
    '\n'
  );
  const rows = parseCsvCustomers(csv);
  assert.deepEqual(rows.map((row) => row.name), ['Acme']);
});

test('pay to label splits the same way as bill', () => {
  const split = splitCombinedBillShipAddress('Pay to: 9 Box St | Ship to: 4 Yard Rd');
  assert.deepEqual(split, { billingAddress: '9 Box St', shippingAddress: '4 Yard Rd' });
  const onlyBill = addressFromCustomerNote('Bill: 650 Stephenson Hwy. Troy, MI 48071');
  assert.equal(onlyBill.isAddressNote, true);
  assert.equal(onlyBill.billingAddress, '650 Stephenson Hwy. Troy, MI 48071');
  assert.equal(addressFromCustomerNote('Bill:  | Ship: ').isAddressNote, true);
});
