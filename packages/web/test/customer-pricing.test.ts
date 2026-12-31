import { expect, it } from 'vitest';
import { comparePlans } from '../src/views/customer-pricing';
it('compares period pricing under retention and usage assumptions without filling missing costs', () => {
  const rows = [
    { charge: 8, cost: 10 },
    { charge: 12, cost: 6 },
    { charge: 100, cost: null },
  ];
  const input = { price: 15, retention: 50, volume: 150, target: 20 };
  expect(comparePlans(rows, input)).toMatchObject({
    kept: 1,
    count: 2,
    original: 4,
    revenue: 15,
    expense: 12,
    profit: 3,
    delta: -1,
    minimum: 15,
    higher: 2,
    loss: 0,
  });
  expect(comparePlans(rows, { ...input, retention: 0 })?.margin).toBeNull();
  expect(comparePlans([], input)).toBeNull();
  expect(comparePlans(rows, { ...input, target: 100 })).toBeNull();
});
