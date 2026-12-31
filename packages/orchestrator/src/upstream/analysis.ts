import type { EngineAdminClient, EngineKind } from '@relay-panel/adapter-core';

type Point = {
  day: string; channel: string; model: string; samples: number; errors: number;
  priced: number; cost: number; list: number; rateSum: number; rates: number;
};

export async function channelHistory(stats: EngineAdminClient['stats'], engine: EngineKind, days: 7 | 30, now = Date.now()) {
  const dates = Array.from({ length: days }, (_, i) =>
    new Date(now + (8 - (days - i) * 24) * 3600000).toISOString().slice(0, 10));
  const points: Point[] = [];
  const failed: string[] = [], truncated: string[] = [];
  let next = 0, skipped = 0;
  // Keep a fixed daily budget, including on very busy sites. Never return request or customer details.
  async function worker() {
    while (next < dates.length) {
      const day = dates[next++]!;
      const buckets = new Map<string, Point>();
      function bucket(channel: string, model: string) {
        const key = JSON.stringify([channel, model]);
        const p = buckets.get(key) ?? { day, channel, model, samples: 0, errors: 0,
          priced: 0, cost: 0, list: 0, rateSum: 0, rates: 0 };
        buckets.set(key, p);
        p.samples++;
        return p;
      }
      try {
        if (engine === 'sub2api' && stats.usageRecords) {
          const page = await stats.usageRecords({ from: day, to: day, page: 1 });
          if (page.total > page.items.length) truncated.push(day);
          for (const r of page.items) {
            if (!r.accountId || !r.model) { skipped++; continue; }
            const p = bucket(r.accountId, r.model);
            if (r.accountRateMultiplier != null && Number.isFinite(r.accountRateMultiplier)) {
              p.rateSum += r.accountRateMultiplier;
              p.rates++;
            }
            if (r.accountCost != null && r.accountCost >= 0 && r.totalCost != null && r.totalCost > 0 && r.costUnit === 'USD') {
              p.cost += r.accountCost;
              p.list += r.totalCost;
              p.priced++;
            }
          }
        } else if (stats.observations) {
          const page = await stats.observations({ day, page: 1 });
          if (page.total > page.sourceIds.length) truncated.push(day);
          for (const r of page.items) {
            if (!r.channelId || !r.model || r.outcome === 'unknown') { skipped++; continue; }
            const p = bucket(r.channelId, r.model);
            if (r.outcome === 'error') p.errors++;
          }
        } else { failed.push(day); continue; }
        points.push(...buckets.values());
      } catch { failed.push(day); }
    }
  }
  await Promise.all([worker(), worker()]);
  return { dates, failed: failed.sort(), truncated: truncated.sort(), skipped, engine,
    points: points.sort((a, b) => a.day.localeCompare(b.day)) };
}
