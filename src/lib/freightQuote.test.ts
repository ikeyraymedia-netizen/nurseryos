import assert from 'node:assert/strict';
import test from 'node:test';
import { cityState, cleanPickupAddresses, dropDeliveryAddress, formatQuoteDay, formatQuoteTime, freightAcceptanceEmail, freightCarrierDrafts, freightCommodity, freightRequestEmail, freightStop, needsTreeTarp, quoteWeightLabel, totalStopWeight } from './freightQuote.ts';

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
  assert.match(mail.subject, /Green Goods/);
  assert.match(mail.text, /enter your rate/i);
  assert.match(mail.text, /https:\/\/nurseryos\.app\/quote\/abc/);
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
