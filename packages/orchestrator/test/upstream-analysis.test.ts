import { expect, it } from 'vitest';
import type { EngineAdminClient } from '@relay-panel/adapter-core';
import { channelHistory } from '../src/upstream/analysis.js';

it('keeps daily aggregates only, marks truncated and failed dates, and bounds concurrency', async () => {
  let running = 0, peak = 0;
  const stats = { usageRecords: async ({ from }: { from: string }) => {
    peak = Math.max(peak, ++running);
    await Promise.resolve();
    running--;
    if (from === '2026-12-30') throw Error('private');
    return { total: 120, items: [{ accountId: '1', userId: 'secret', model: 'a', costUnit: 'USD',
      accountCost: 2, totalCost: 3, accountRateMultiplier: 1 }, { accountId: null }] };
  } } as unknown as EngineAdminClient['stats'];
  const result = await channelHistory(stats, 'sub2api', 7, Date.parse('2026-12-30T16:01:00Z'));
  expect(result.failed).toEqual(['2026-12-30']);
  expect(result.truncated).toHaveLength(6);
  expect(result.skipped).toBe(6);
  expect(result.points[0]).toMatchObject({ cost: 2, list: 3, priced: 1 });
  expect(JSON.stringify(result)).not.toMatch(/secret|private/);
  expect(peak).toBe(2);
});
