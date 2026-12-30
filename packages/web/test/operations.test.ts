import { expect, it } from 'vitest';
import type { SiteView, AlertView, FinanceSummaryResponse as Report } from '../src/api/types';
import { compareSites, issues, periods } from '../src/views/operations';

it('compares complete Beijing days across leap day', () => {
  expect(periods(30, Date.parse('2024-02-29T16:00:00Z'))).toEqual([
    { from: '2024-01-31', to: '2024-02-29' }, { from: '2024-01-01', to: '2024-01-30' },
  ]);
});
function data(cost: number, costUnit = 'USD') {
  const row = { ok: true, cost, profit: -1, slug: 'a', costSource: 'engine' };
  return { costUnit, rows: [row, { ...row, slug: 'b', costSource: 'ratio', costRatio: 0.3, profit: 2 },
    { ...row, slug: 'c', cost: null, profit: null }] } as Report;
}
it('orders known profits, retains losses and excludes changed estimates', () => {
  const prior = data(10);
  prior.rows[1]!.costRatio = 0.6;
  const result = compareSites(data(12), prior);
  expect(result.rows.map(r => [r.slug, r.delta])).toEqual([['b', null], ['a', 2]]);
  expect(result).toMatchObject({ count: 1, delta: 2, percent: 20 });
});
it('does not divide by zero or compare different units', () => {
  expect(compareSites(data(3), data(0))).toMatchObject({ percent: null, delta: 6 });
  expect(compareSites(data(3), data(1, 'CNY')).delta).toBeNull();
  expect(compareSites(data(3)).count).toBe(0);
});
it('groups probe failures, open alerts and losses without counting resolved alerts', () => {
  const alerts = ['open', 'open', 'resolved'].map(status => ({ siteSlug: 'a', status })) as AlertView[];
  const sites = [{ slug: 'c' }, { slug: 'a', ok: false }, { slug: 'b' }] as SiteView[];
  expect(issues(sites, alerts, data(2))).toMatchObject([{ down: true, loss: true, open: 2 }, { missing: true }]);
});
