import type { SiteView } from '../api/types';

export function summarizeUsage(sites: Pick<SiteView, 'usage24h'>[]) {
  let requests = 0;
  let reporting = 0;
  let priced = 0;
  const costs = new Map<string, number>();
  for (const { usage24h } of sites) {
    if (!usage24h) continue;
    const { requests: count, cost, costUnit } = usage24h;
    if (typeof count === 'number' && Number.isFinite(count)) {
      requests += count;
      reporting++;
    }
    const unit = costUnit?.trim();
    // 没有单位时无法确认可加性，保留单站数值，排除出总额。
    if (unit && typeof cost === 'number' && Number.isFinite(cost)) {
      costs.set(unit, (costs.get(unit) ?? 0) + cost);
      priced++;
    }
  }
  return { requests, reporting, priced, costs: [...costs].sort(([a], [b]) => a.localeCompare(b)) };
}
