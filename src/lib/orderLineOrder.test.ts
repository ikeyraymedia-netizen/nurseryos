import assert from 'node:assert/strict';
import test from 'node:test';
import { linesWithPulledLast } from './orderLineOrder.ts';

test('fully pulled lines sink below lines that still need pulling', () => {
  const lines = linesWithPulledLast([
    { id: 'a', quantity: 4, pulledQuantity: 4 },
    { id: 'b', quantity: 2, pulledQuantity: 0 },
    { id: 'c', quantity: 3, pulledQuantity: 1 },
    { id: 'd', quantity: 5, pulledQuantity: 5 }
  ]);
  assert.deepEqual(
    lines.map((line) => line.id),
    ['b', 'c', 'a', 'd']
  );
});
