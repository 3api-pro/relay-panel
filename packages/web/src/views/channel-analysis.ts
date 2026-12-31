import type { ChannelBalanceView as Channel } from '../api/types';

export interface Observation {
  day: string; channel: string; model: string; samples: number; errors: number;
  priced: number; cost: number; list: number; rateSum: number; rates: number;
}
export interface History {
  dates: string[]; failed: string[]; truncated: string[]; skipped: number;
  engine: string; points: Observation[];
}

export function assess(c: Channel, points: Observation[]) {
  const offline = !c.siteOk || !c.enabled || c.schedulable === false;
  const exhausted = c.kind === 'quota' && c.remaining != null && c.remaining <= 0;
  const urgent = exhausted || !!c.low || (c.daysLeft != null && c.daysLeft < 3);
  const samples = points.reduce((n, p) => n + p.samples, 0);
  const errors = points.reduce((n, p) => n + p.errors, 0);
  const score = offline || exhausted ? 0 : Math.max(0, 100 - (urgent ? 30 : 0) -
    (c.priceOrderOk === false ? 10 : 0) - (samples ? Math.round(errors / samples * 60) : 0));
  return { c, score, samples, errors, urgent, offline, exhausted };
}

export function rates(points: Observation[]) {
  let last: number | null = null;
  return points.map(p => {
    const value = p.rates ? p.rateSum / p.rates : null;
    const delta = last != null && last > 0 && value != null ? (value / last - 1) * 100 : null;
    const alert = delta != null && Math.abs(delta) >= 5 - 1e-8;
    if (value != null) last = value;
    return { day: p.day, value, delta, alert };
  });
}

export function analyze(channels: Channel[], history: History) {
  const grouped = new Map<string, Observation[]>();
  for (const p of history.points) {
    const group = grouped.get(p.channel) ?? [];
    group.push(p);
    grouped.set(p.channel, group);
  }
  const health = channels.map(c => assess(c, grouped.get(c.id) ?? [])).sort((a, b) => a.score - b.score);
  const rows = health.flatMap(h => {
    const byModel = new Map<string, Observation[]>();
    for (const p of grouped.get(h.c.id) ?? []) {
      const group = byModel.get(p.model) ?? [];
      group.push(p);
      byModel.set(p.model, group);
    }
    for (const model of h.c.models ?? []) if (!byModel.has(model)) byModel.set(model, []);
    return [...byModel].map(([model, points]) => {
      const series = rates(points);
      const list = points.reduce((n, p) => n + p.list, 0);
      const cost = points.reduce((n, p) => n + p.cost, 0);
      const priced = points.reduce((n, p) => n + p.priced, 0);
      const factor = list > 0 ? cost / list : null;
      return { ...h, model, series, list, cost, priced, factor, changes: series.filter(p => p.alert),
        days: new Set(points.filter(p => p.priced).map(p => p.day)) };
    });
  }).sort((a, b) => a.model.localeCompare(b.model) || (a.factor ?? Infinity) - (b.factor ?? Infinity));
  const eligible = (r: typeof rows[number]) => r.factor != null && r.factor > 0 && r.priced >= 10 &&
    r.days.size >= 2 && !r.offline && !r.exhausted && r.days.has(history.dates.at(-1)!);
  const candidates = new Map<string, typeof rows>();
  for (const row of rows) {
    if (!eligible(row) || row.urgent || row.errors || row.changes.length) continue;
    const group = candidates.get(row.model) ?? [];
    group.push(row);
    candidates.set(row.model, group);
  }
  const suggestions = rows.flatMap(source => {
    if (!eligible(source) || history.failed.length) return [];
    const target = candidates.get(source.model)?.find(t => t.c.id !== source.c.id &&
      source.c.siteSlug === t.c.siteSlug &&
      t.factor! <= source.factor! * 0.95 &&
      source.c.routingScopes?.length && source.c.routingScopes.every(s => t.c.routingScopes?.includes(s)) &&
      [...source.days].every(d => t.days.has(d)));
    if (!target) return [];
    const estimate = source.cost - source.list * target.factor!;
    return [{ source, target, estimate }];
  }).sort((a, b) => b.estimate - a.estimate);
  return { health, rows, suggestions };
}
