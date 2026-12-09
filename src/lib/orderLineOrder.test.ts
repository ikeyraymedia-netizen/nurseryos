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

test('fully loaded lines sink below pulled lines that are still off the truck', () => {
  const lines = linesWithPulledLast([
    { id: 'a', quantity: 4, pulledQuantity: 4, loadedQuantity: 4 },
    { id: 'b', quantity: 2, pulledQuantity: 0, loadedQuantity: 0 },
    { id: 'c', quantity: 3, pulledQuantity: 3, loadedQuantity: 0 },
    { id: 'd', quantity: 5, pulledQuantity: 1, loadedQuantity: 5 }
  ]);
  assert.deepEqual(
    lines.map((line) => line.id),
    ['b', 'c', 'a', 'd']
  );
});
