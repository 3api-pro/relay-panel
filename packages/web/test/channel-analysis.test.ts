import { expect, it } from 'vitest';
import { analyze, assess, rates, type History } from '../src/views/channel-analysis';
import type { ChannelBalanceView } from '../src/api/types';

const channels = ['a', 'b'].map(id => ({ id, name: id, siteSlug: 'site', siteLabel: 'site', siteOk: true,
  kind: 'quota', coverage: 'exact', enabled: true, accountType: 'apikey', routingScopes: ['prod'] } as ChannelBalanceView));
const dates = ['2026-11-01', '2026-11-02'];
const data: History = { engine: 'sub2api', dates, failed: [], skipped: 0, truncated: [],
  points: dates.flatMap(day => channels.map(c => ({ channel: c.id, day, model: 'alpha',
    priced: 6, list: 10, cost: c.id === 'a' ? 8 : 5, samples: 6, errors: 0, rateSum: 6, rates: 6 }))) };

it('uses matched list cost, not request count, for estimated savings', () => {
  expect(analyze(channels, data).suggestions.map(s => s.estimate)).toEqual([6]);
});
it('excludes wrong model, scope, site, failed dates, paused and depleted alternatives', () => {
  for (const change of [{ routingScopes: [] }, { siteSlug: 'other' }, { enabled: false }, { remaining: 0 },
    { daysLeft: 2 }, { schedulable: false }]) {
    expect(analyze([channels[0]!, { ...channels[1]!, ...change }], data).suggestions).toHaveLength(0);
  }
  expect(analyze(channels, { ...data, failed: ['day'] }).suggestions).toHaveLength(0);
  expect(analyze(channels, { ...data, points: data.points.map(p => ({ ...p, model: p.channel })) }).suggestions).toHaveLength(0);
});
it('does not infer supplier costs from customer charges or missing samples', () => {
  expect(analyze(channels, { ...data, points: data.points.map(p => ({ ...p, priced: 0, cost: 0, list: 0 })) }).suggestions).toHaveLength(0);
  expect(analyze(channels, { ...data, points: data.points.slice(0, 2) }).suggestions).toHaveLength(0);
});
it('flags both directions at 5% without dividing by zero', () => {
  const series = rates([1, 1.05, 0.99, 0, 1].map(rateSum => ({ ...data.points[0]!, rateSum, rates: 1 })));
  expect(series.map(p => p.alert)).toEqual([false, true, true, true, false]);
  expect(series[4]!.delta).toBeNull();
});
it('scores exhausted, paused and error-heavy channels separately', () => {
  expect(assess({ ...channels[0]!, remaining: 0 }, [])).toMatchObject({ score: 0, urgent: true });
  expect(assess({ ...channels[0]!, enabled: false }, []).score).toBe(0);
  expect(assess(channels[0]!, [{ ...data.points[0]!, errors: 3 }]).score).toBe(70);
});
