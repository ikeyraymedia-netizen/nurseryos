import assert from 'node:assert/strict';
import test from 'node:test';
import { cityState, cleanPickupAddresses, dropDeliveryAddress, formatQuoteDay, formatQuoteTime, FREIGHT_QUOTE_LINK, freightAcceptanceEmail, freightCarrierDrafts, freightCommodity, freightCoveredEmail, freightCoveredRecipients, freightRejectionEmail, freightRejectionReason, freightRepNotice, freightQuoteNotes, freightRequestEmail, freightStop, needsTreeTarp, nextQuoteDay, quoteEmail, quotePhone, collapseSameCarrierQuotes, quoteRequestRecipient, recordCarrierQuote, quoteWeightLabel, salesRepsForTruck, totalStopWeight } from './freightQuote.ts';

test('city and state come from the last address line', () => {
  assert.equal(cityState('11428 US 165\nForest Hill, LA 71430'), 'Forest Hill, LA');
  assert.equal(cityState('PO BOX 3\nJena, LA 71342'), 'Jena, LA');
});

test('a carrier stop keeps the city and weight and drops the price', () => {
  const stop = freightStop({
    customerName: 'Peters Creek',
    shippingAddress: '10 Main St\nBirmingham, AL 35203',
    weightLbs: 4200.4
  });
  assert.deepEqual(stop, {
    customer: 'Peters Creek',
    city: 'Birmingham, AL',
    address: '10 Main St\nBirmingham, AL 35203',
    weightLbs: 4200
  });
  assert.equal(JSON.stringify(stop).includes('14.5'), false);
  assert.equal(totalStopWeight([stop, freightStop({ weightLbs: 800 })]), 5000);
});

test('a drop uses the bill of lading address ahead of the customer ship-to', () => {
  assert.equal(
    dropDeliveryAddress('500 BOL St\nSpringdale, AR', '10 Main St\nBirmingham, AL'),
    '500 BOL St\nSpringdale, AR'
  );
  assert.equal(dropDeliveryAddress('', '10 Main St\nBirmingham, AL'), '10 Main St\nBirmingham, AL');
});

test('the carrier sees the truck limit, not the real load weight', () => {
  assert.equal(quoteWeightLabel("26' Box"), '10k lbs or less');
  assert.equal(quoteWeightLabel("26' Refer"), '10k lbs or less');
  assert.equal(quoteWeightLabel('Semi Flatbed'), '45,000 or less');
  assert.equal(quoteWeightLabel("53' Semi"), '45,000 or less');
  assert.equal(quoteWeightLabel("28' Gooseneck"), '18,500 lbs or less');
});

test('commodity names stay in the list, with the capitalization fixed', () => {
  assert.equal(freightCommodity('floor loaded plants'), 'Floor Loaded Plants');
  assert.equal(freightCommodity('Racked Plants'), 'Racked Plants');
  assert.equal(freightCommodity('trees'), 'Trees');
  assert.equal(freightCommodity('something else'), 'Floor Loaded Plants');
  assert.equal(needsTreeTarp('Trees', true), true);
  assert.equal(needsTreeTarp('trees', 'on'), true);
  assert.equal(needsTreeTarp('Trees', false), false);
  assert.equal(needsTreeTarp('Floor Loaded Plants', true), false);
});

test('a carrier picks a day and a time for pickup and delivery', () => {
  assert.equal(formatQuoteDay('2026-12-10'), 'Thu, Dec 10');
  assert.equal(formatQuoteTime('08:30'), '8:30 AM');
  assert.equal(formatQuoteTime('15:00'), '3:00 PM');
});

test('carrier emails keep valid addresses and reject a bad one', () => {
  assert.deepEqual(
    freightCarrierDrafts([
      { name: 'Cajun Freight', email: 'Dispatch@Cajun.Example' },
      { name: '', email: '' },
      { name: 'Same', email: 'dispatch@cajun.example' }
    ]),
    { carriers: [{ name: 'Cajun Freight', email: 'dispatch@cajun.example' }] }
  );
  assert.deepEqual(freightCarrierDrafts([{ name: 'Bayou Broker', email: 'not-an-email' }]), {
    error: 'Enter a valid email for each carrier or broker.'
  });
});

test('getting quotes emails the carrier the link', () => {
  const mail = freightRequestEmail({
    nurseryName: 'Bayou State Plant Co',
    truckName: 'Green Goods',
    loadingDate: '2026-12-08',
    url: 'https://nurseryos.app/quote/abc'
  });
  assert.equal(mail.subject, 'Bayou State Plant Co. Freight Quote Green Goods');
  assert.match(mail.text, /Do not reply to this email/i);
  assert.match(mail.text, /enter your rate/i);
  assert.match(mail.text, /https:\/\/nurseryos\.app\/quote\/abc/);
});

test('quote request email shows the drops and any pickup or drop time', () => {
  const mail = freightRequestEmail({
    nurseryName: 'Bayou State Plant Co',
    truckName: 'Green Trade / Creech',
    truckType: "26' Box",
    loadingDate: '2026-12-07',
    commodity: 'Floor Loaded Plants',
    treeTarp: false,
    pickups: ['11428 US 165\nForest Hill, LA'],
    stops: [
      {
        customer: 'Creech Landscape',
        address: '100 Deerhaven Lane\nMilton, GA',
        deliveryDate: '2026-12-08',
        deliveryTime: '07:00',
        cutoffTime: '14:00'
      },
      {
        customer: 'SiteOne',
        address: '200 Main St\nAtlanta, GA',
        deliveryDate: '2026-12-09',
        deliveryTime: '09:00'
      }
    ],
    weightLabel: '10k lbs or less',
    pickupTime: '08:30',
    url: FREIGHT_QUOTE_LINK
  });
  assert.equal(mail.subject, "Bayou State Plant Co. Freight Quote 26' Box Green Trade / Creech");
  assert.match(mail.text, /Creech Landscape/);
  assert.match(mail.text, /100 Deerhaven Lane/);
  assert.match(mail.text, /Milton, GA/);
  assert.match(mail.text, /Delivery: Tue, Dec 8 at 7:00 AM/);
  assert.match(mail.text, /Receiver cutoff: 2:00 PM/);
  assert.match(mail.text, /Delivery: Wed, Dec 9 at 9:00 AM/);
  assert.equal(mail.text.split('Receiver cutoff:').length, 2);
  assert.match(mail.text, /Pickup is Mon, Dec 7 at 8:30 AM/);
  assert.match(mail.text, /26' Box/);
  assert.match(mail.text, /Floor Loaded Plants/);
  assert.match(mail.text, /10k lbs or less/);
  assert.match(mail.text, /SiteOne/);
  assert.equal(nextQuoteDay('2026-12-07'), '2026-12-08');
  assert.equal(nextQuoteDay('2026-12-31'), '2027-01-01');
  assert.match(mail.text, new RegExp(FREIGHT_QUOTE_LINK.replace(/[{}]/g, '\\$&')));
  assert.doesNotMatch(mail.text, /^Notes$/m);
});

test('quote request email includes carrier notes when the nursery typed them', () => {
  const mail = freightRequestEmail({
    nurseryName: 'Bayou State Plant Co',
    truckName: 'Green Goods',
    loadingDate: '2026-12-08',
    notes: '  Call the yard before 7. Driver needs a tarp.  ',
    url: 'https://nurseryos.app/quote/abc'
  });
  assert.equal(freightQuoteNotes('  Call the yard before 7. Driver needs a tarp.  '), 'Call the yard before 7. Driver needs a tarp.');
  assert.equal(freightQuoteNotes('x'.repeat(1200)).length, 1000);
  assert.match(mail.text, /Notes\nCall the yard before 7\. Driver needs a tarp\./);
});

test('using a rate writes the booking email', () => {
  const mail = freightAcceptanceEmail({
    nurseryName: 'Bayou State Plant Co',
    truckName: 'Green Trade / Creech',
    loadingDate: '2026-12-07',
    carrierName: 'Cajun Freight',
    amount: 1850,
    url: 'http://localhost:3000/quote/abc#book'
  });
  assert.match(mail.subject, /Green Trade \/ Creech/);
  assert.match(mail.text, /Cajun Freight/);
  assert.match(mail.text, /\$1,850\.00/);
  assert.match(mail.text, /pickup time/i);
  assert.match(mail.text, /#book/);
});

test('using a rate tells the other carriers the load is covered', () => {
  const quotes = [
    { id: 'a', email: 'chosen@carrier.example', carrierName: 'Cajun Freight' },
    { id: 'b', email: 'other@broker.example', carrierName: 'TQL' },
    { id: 'c', email: 'Chosen@carrier.example', carrierName: 'Cajun Freight desk' },
    { id: 'd', email: 'passed@carrier.example', carrierName: 'Passed Freight', rejectedAt: '2026-12-07T12:00:00.000Z' },
    { id: 'e', email: '', carrierName: 'No Email Freight' }
  ];
  assert.deepEqual(freightCoveredRecipients(quotes, 'a'), [
    { email: 'other@broker.example', carrierName: 'TQL' }
  ]);
  const mail = freightCoveredEmail({
    nurseryName: 'Bayou State Plant Co',
    truckName: 'Green Trade / Creech',
    carrierName: 'TQL'
  });
  assert.equal(mail.subject, 'This load is covered — Green Trade / Creech');
  assert.match(mail.text, /has covered the load on Green Trade \/ Creech/);
  assert.match(mail.text, /Thank you for the quote from TQL/);
  assert.doesNotMatch(mail.text, /\$/);
  assert.doesNotMatch(mail.text, /quote\//);
});

test('rejecting a quote writes the carrier email with the reason', () => {
  assert.equal(freightRejectionReason('  Rate is too high.  '), 'Rate is too high.');
  assert.equal(freightRejectionReason('   '), '');
  const mail = freightRejectionEmail({
    nurseryName: 'Bayou State Plant Co',
    truckName: 'Green Trade / Creech',
    carrierName: 'Cajun Freight',
    reason: 'Rate is too high.'
  });
  assert.equal(mail.subject, 'We cannot use this truck — Green Trade / Creech');
  assert.match(mail.text, /Bayou State Plant Co cannot use the truck quoted by Cajun Freight/);
  assert.match(mail.text, /Reason: Rate is too high\./);
});

test('a quote or booking alerts the truck sales rep, and the nursery managers when no rep matches', () => {
  const members = [
    { userId: 'ikey', displayName: 'Ikey Ray', email: 'Ikey@Bayou.Example', role: 'owner' },
    { userId: 'nathan', displayName: 'Nathan Cole', email: 'nathan@bayou.example', role: 'sales' },
    { userId: 'office', displayName: 'Office', email: 'office@bayou.example', role: 'admin' }
  ];
  const reps = salesRepsForTruck(members, ['Ikey', 'Ikey Ray']);
  assert.deepEqual(reps.map((rep) => rep.userId), ['ikey']);
  assert.equal(reps[0]?.email, 'ikey@bayou.example');
  assert.deepEqual(salesRepsForTruck(members, ['Nathan Cole']).map((rep) => rep.userId), ['nathan']);
  assert.deepEqual(
    salesRepsForTruck(members, []).map((rep) => rep.userId),
    ['ikey', 'office']
  );
  assert.deepEqual(quoteRequestRecipient({ userId: 'nathan', email: ' Nathan@Bayou.Example ' }), {
    userId: 'nathan',
    email: 'nathan@bayou.example',
    name: 'nathan@bayou.example'
  });
  assert.equal(quoteRequestRecipient({ userId: 'nathan', email: 'not-an-email' }), null);
  assert.equal(quoteRequestRecipient({ userId: '', email: 'nathan@bayou.example' }), null);

  const quote = freightRepNotice({
    kind: 'quote',
    truckName: 'Green Trade / Creech',
    carrierName: 'TQL',
    amount: 1850,
    phone: '(318) 555-0100',
    email: 'dispatch@carrier.example'
  });
  assert.equal(quote.title, 'Quote received · Green Trade / Creech');
  assert.match(quote.body, /\$1,850\.00/);
  assert.match(quote.body, /\(318\) 555-0100/);
  assert.match(quote.text, /dispatch@carrier\.example/);

  const booked = freightRepNotice({
    kind: 'booked',
    truckName: 'Green Trade / Creech',
    carrierName: 'TQL',
    amount: 1850,
    pickupDate: '2026-12-08',
    pickupTime: '07:00',
    etaDate: '2026-12-09',
    etaTime: '14:00'
  });
  assert.equal(booked.subject, 'Truck booked · Green Trade / Creech');
  assert.match(booked.body, /Pickup ETA Tue, Dec 8 at 7:00 AM/);
  assert.doesNotMatch(booked.body, /2:00 PM/);
});

test('a carrier quote keeps a real email and a 10-digit cell number', () => {
  assert.equal(quoteEmail(' Dispatch@Carrier.Example '), 'dispatch@carrier.example');
  assert.equal(quoteEmail('not-an-email'), '');
  assert.equal(quotePhone('3185550100'), '(318) 555-0100');
  assert.equal(quotePhone('+1 (318) 555-0100'), '(318) 555-0100');
  assert.equal(quotePhone('555-0100'), '');
});

test('pickup addresses keep the nursery and any extra stops, without blanks', () => {
  assert.deepEqual(
    cleanPickupAddresses([
      '11428 US 165\nForest Hill, LA',
      '   ',
      '11428 US 165, Forest Hill, LA',
      '200 Grower Rd\nAlexandria, LA'
    ]),
    ['11428 US 165\nForest Hill, LA', '11428 US 165, Forest Hill, LA', '200 Grower Rd\nAlexandria, LA']
  );
});

test('a second identical TQL quote updates the first instead of adding another', () => {
  const first = {
    id: 'q1',
    carrierName: 'TQL',
    amount: 1850,
    pickupWindow: '',
    pickupDate: '2026-12-08',
    pickupTime: '07:00',
    deliveryDate: '2026-12-09',
    deliveryTime: '14:00',
    note: '',
    email: 'desk1@tql.example',
    phone: '(318) 555-0100',
    submittedAt: '2026-12-07T12:00:00.000Z',
    bookedAt: '',
    etaDate: '',
    etaTime: '',
    rejectedAt: '',
    rejectedReason: ''
  };
  const again = {
    ...first,
    id: 'q2',
    carrierName: ' tql ',
    email: 'desk2@tql.example',
    phone: '(318) 555-0199',
    note: 'Same desk rate',
    submittedAt: '2026-12-07T13:00:00.000Z'
  };
  const recorded = recordCarrierQuote([first], again);
  assert.equal(recorded.duplicate, true);
  assert.equal(recorded.quotes.length, 1);
  assert.equal(recorded.saved.id, 'q1');
  assert.equal(recorded.saved.email, 'desk2@tql.example');
  assert.equal(recorded.saved.phone, '(318) 555-0199');

  const differentDay = recordCarrierQuote([first], { ...again, id: 'q3', deliveryDate: '2026-12-10' });
  assert.equal(differentDay.duplicate, false);
  assert.equal(differentDay.quotes.length, 2);

  const shown = collapseSameCarrierQuotes([first, again, { ...again, id: 'q4', deliveryTime: '16:00' }], 'q2');
  assert.deepEqual(shown.map((quote) => quote.id), ['q2', 'q4']);
  assert.equal(shown[0].email, 'desk2@tql.example');
});
