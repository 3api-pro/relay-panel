import type { AlertView, FinanceSummaryResponse as Report, SiteView } from '../api/types';

export function periods(days: 7 | 30, now = Date.now()) {
  const date = (ago: number) => new Date(now + (8 - 24 * ago) * 3600000).toISOString().slice(0, 10);
  return [{ from: date(days), to: date(1) }, { from: date(days * 2), to: date(days + 1) }] as const;
}

export function compareSites(current: Report, previous?: Report) {
  const prior = new Map((previous?.costUnit === current.costUnit ? previous.rows : []).map(r => [r.slug, r]));
  const ranking = current.rows.filter(r => r.ok && Number.isFinite(r.profit) && Number.isFinite(r.cost))
    .sort((a, b) => b.profit! - a.profit! || a.slug.localeCompare(b.slug));
  let base = 0, total = 0, count = 0;
  const rows = ranking.map(row => {
    const before = prior.get(row.slug);
    if (!before?.ok || !Number.isFinite(before.cost) || !row.costSource ||
      row.costSource !== before.costSource || (row.costSource === 'ratio' && row.costRatio !== before.costRatio)) {
      return { ...row, delta: null };
    }
    count++;
    base += before.cost!;
    total += row.cost!;
    return { ...row, delta: row.cost! - before.cost! };
  });
  return { rows, count, base, total, delta: count ? total - base : null,
    percent: base > 0 ? (total - base) / base * 100 : null };
}

export function issues(sites: SiteView[], alerts: AlertView[], report?: Report) {
  const bySlug = new Map(report?.rows.map(r => [r.slug, r]));
  const counts = new Map<string, number>();
  for (const a of alerts) {
    if (a.siteSlug && a.status === 'open') counts.set(a.siteSlug, (counts.get(a.siteSlug) ?? 0) + 1);
  }
  return sites.flatMap(site => {
    const r = bySlug.get(site.slug);
    const down = site.ok === false || !!site.error || ['failed', 'error'].includes(site.status);
    const loss = r?.ok && r.profit != null && r.profit < 0;
    const missing = r && (!r.ok || r.cost == null);
    const open = counts.get(site.slug) ?? 0;
    return down || loss || missing || open ? [{ site, down, loss, missing, open }] : [];
  }).sort((a, b) => Number(b.down) - Number(a.down) || b.open - a.open);
}
