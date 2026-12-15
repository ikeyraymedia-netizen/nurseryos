import test from 'node:test';
import assert from 'node:assert/strict';
import { CustomerOrder } from '../types';
import { filterOrdersForPermissions, isCustomerPickupOrder } from './orderVisibility';

function order(partial: Partial<CustomerOrder> & Pick<CustomerOrder, 'id'>): CustomerOrder {
  return {
    customerName: partial.id,
    orderNumber: partial.id,
    dateCreated: '2026-12-15T00:00:00.000Z',
    items: [],
    originalText: '',
    status: 'pending',
    totalWeightLbs: 0,
    ...partial
  };
}

test('customer pickup stays on the yard list when direct ship is hidden', () => {
  const pickup = order({ id: 'pickup', customerPickup: true });
  const direct = order({ id: 'direct', directShip: true });
  const visible = filterOrdersForPermissions([pickup, direct], { canViewDirectShipOrders: false });
  assert.equal(isCustomerPickupOrder(pickup), true);
  assert.deepEqual(
    visible.map((item) => item.id),
    ['pickup']
  );
});
