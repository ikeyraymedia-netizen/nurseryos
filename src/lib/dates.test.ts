import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canonicalPaymentTerms,
  dueDateFromPaymentTerms,
  formatDateKey,
  invoicePaymentTermOptions
} from './dates.ts';

test('due on receipt is the invoice day, not a month later', () => {
  assert.equal(dueDateFromPaymentTerms('2026-12-03', 'Due on Receipt'), '2026-12-03');
  assert.equal(dueDateFromPaymentTerms('2026-12-03', 'COD'), '2026-12-03');
  assert.equal(dueDateFromPaymentTerms('2026-12-03', 'Net 30'), '2027-01-02');
});

test('NET 30 is Net 30, not the Due on Receipt menu fallback', () => {
  assert.equal(canonicalPaymentTerms('NET 30'), 'Net 30');
  assert.equal(canonicalPaymentTerms('Due on Receipt'), 'Due on Receipt');
  assert.equal(canonicalPaymentTerms('due on receipt'), 'Due on Receipt');
  assert.equal(dueDateFromPaymentTerms('2026-12-17', 'NET 30'), '2027-01-16');
  assert.equal(
    dueDateFromPaymentTerms('2026-12-17', canonicalPaymentTerms('Due on Receipt')),
    '2026-12-17'
  );
  const options = invoicePaymentTermOptions('NET 30');
  assert.equal(options[0], 'Due on Receipt');
  assert.ok(options.includes('Net 30'));
  assert.equal(options.includes('NET 30'), false);
});

test('a date key prints that calendar day', () => {
  const printed = formatDateKey('2026-12-03');
  assert.match(printed, /December/);
  assert.match(printed, /3/);
  assert.doesNotMatch(printed, /January/);
});
