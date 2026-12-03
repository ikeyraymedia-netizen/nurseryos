import test from 'node:test';
import assert from 'node:assert/strict';
import { capacitiesByTruckType, getTruckWeightCapacity } from './capacity';
import {
  addTruckType,
  DEFAULT_TRUCK_TYPES,
  parseTruckCapacity,
  removeTruckType,
  setTruckTypeCapacity,
  truckTypeNameError
} from './truckTypes';

test('a nursery can add a truck and the weight it holds', () => {
  const next = addTruckType(DEFAULT_TRUCK_TYPES, "  53' box  ", '12,000 lbs');
  const added = next.find((item) => item.name === "53' box");
  assert.equal(added?.capacityLbs, 12000);
  assert.equal(next.length, DEFAULT_TRUCK_TYPES.length + 1);
});

test('a blank or huge weight is rejected', () => {
  assert.equal(parseTruckCapacity(''), null);
  assert.equal(parseTruckCapacity('0'), null);
  assert.equal(parseTruckCapacity('250000'), null);
  assert.equal(addTruckType(DEFAULT_TRUCK_TYPES, 'Pup', '').length, DEFAULT_TRUCK_TYPES.length);
});

test('direct ship stays off the editable truck list', () => {
  assert.equal(truckTypeNameError(DEFAULT_TRUCK_TYPES, 'Direct ship'), 'directShip');
  assert.equal(truckTypeNameError(DEFAULT_TRUCK_TYPES, '  '), 'empty');
  assert.equal(truckTypeNameError([{ name: "26' Box", capacityLbs: 10000 }], "26' box"), 'duplicate');
});

test('removing a type leaves the rest', () => {
  const next = removeTruckType(
    [
      { name: "26' Box", capacityLbs: 10000 },
      { name: "53' Semi", capacityLbs: 45000 }
    ],
    "26' Box"
  );
  assert.deepEqual(next, [{ name: "53' Semi", capacityLbs: 45000 }]);
});

test('a saved weight replaces the guessed trailer limit', () => {
  const changed = setTruckTypeCapacity(DEFAULT_TRUCK_TYPES, "26' Box", 14000);
  const map = capacitiesByTruckType(changed);
  assert.equal(getTruckWeightCapacity("26' Box", map), 14000);
  assert.equal(getTruckWeightCapacity("53' Semi", map), 45000);
  assert.equal(getTruckWeightCapacity('Hotshot'), 20000);
});
