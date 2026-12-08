import assert from 'node:assert/strict';
import test from 'node:test';
import { deliveryOrderIds, sortOrdersByDropSequence } from './loadSequence.ts';

test('the first drop is the last order loaded on the truck', () => {
  assert.deepEqual(deliveryOrderIds(['creech', 'siteone']), ['siteone', 'creech']);
  assert.deepEqual(deliveryOrderIds(['only']), ['only']);
  const drops = sortOrdersByDropSequence(
    [
      { id: 'creech', customer: 'Creech' },
      { id: 'siteone', customer: 'SiteOne' }
    ],
    { id: 'truck', orderIds: ['creech', 'siteone'] }
  );
  assert.deepEqual(
    drops.map((order) => order.id),
    ['siteone', 'creech']
  );
});
