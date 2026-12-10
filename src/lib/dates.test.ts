import assert from 'node:assert/strict';
import test from 'node:test';
import { dueDateFromPaymentTerms, formatDateKey } from './dates.ts';

test('due on receipt is the invoice day, not a month later', () => {
  assert.equal(dueDateFromPaymentTerms('2026-12-03', 'Due on Receipt'), '2026-12-03');
  assert.equal(dueDateFromPaymentTerms('2026-12-03', 'COD'), '2026-12-03');
  assert.equal(dueDateFromPaymentTerms('2026-12-03', 'Net 30'), '2027-01-02');
});

test('a date key prints that calendar day', () => {
  const printed = formatDateKey('2026-12-03');
  assert.match(printed, /December/);
  assert.match(printed, /3/);
  assert.doesNotMatch(printed, /January/);
});
