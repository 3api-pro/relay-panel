import { expect, it } from 'vitest';
import { summarizeUsage } from '../src/views/overview-usage';

it('keeps independent totals per unit and counts zero as reported', () => {
  expect(summarizeUsage([
    { usage24h: { requests: 0, cost: 0, costUnit: 'CNY' } },
    { usage24h: { requests: 4, cost: 2, costUnit: 'USD' } },
    { usage24h: { cost: 3, costUnit: ' USD ' } },
  ])).toEqual({ requests: 4, reporting: 2, priced: 3, costs: [['CNY', 0], ['USD', 5]] });
});

it('excludes missing units and non-finite values from coverage', () => {
  expect(summarizeUsage([{}, { usage24h: { requests: NaN, cost: 3 } },
    { usage24h: { costUnit: 'USD', cost: Infinity } }]))
    .toEqual({ requests: 0, reporting: 0, priced: 0, costs: [] });
});
