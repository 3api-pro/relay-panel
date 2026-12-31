import { closeDay, round, plus, type Book, type Posting } from './books.js';
import { addDaysStr } from '../customers/service.js';
import { overview, type state } from './settlement.js';
type Value = number | null;
type Model = { model: string; revenue: Value; cost: Value; tokens: Value; calls: number };
type Unit = {
  name: string;
  before: number;
  after: number;
  oldTokens: Value;
  tokens: Value;
  oldCost: Value;
  cost: Value;
};
export type Source = {
  slug: string;
  engine: string;
  rows: Book[];
  items: Posting[];
  financial: Awaited<ReturnType<typeof state>>;
};
export function portfolio(input: Source[], today: string, change: number) {
  const models = new Map<string, Model>(),
    units = new Map<string, Unit>();
  const start = addDaysStr(today, -30),
    recent = addDaysStr(today, -7),
    previous = addDaysStr(today, -14);
  const forecast = [7, 30].map((days) => ({ days, cost: 0 as Value, incoming: 0, outgoing: 0, net: 0 }));
  const sites = input.map(({ slug, engine, rows, items, financial }) => {
    let revenue: Value = 0,
      cost: Value = 0,
      net = 0;
    const history = rows.filter((r) => r.day >= start && r.day < today);
    for (const r of history) {
      revenue = plus(revenue, r.charge);
      cost = plus(cost, r.cost);
      closeDay(r, items, engine, (p, c) => {
        const model = p.model || '—';
        const m = models.get(model) ?? { model, revenue: 0, cost: 0, tokens: 0, calls: 0 };
        m.revenue = plus(m.revenue, p.subscription ? null : p.charge);
        m.cost = plus(m.cost, c);
        m.calls += p.count;
        m.tokens = plus(m.tokens, p.tokens ?? null);
        models.set(model, m);
        if (r.day < previous) return;
        const name = [slug, p.channel || '—', model].join(' / ');
        const u = units.get(name) ?? { name, before: 0, after: 0, oldTokens: 0, tokens: 0, oldCost: 0, cost: 0 };
        if (r.day >= recent) {
          u.after += p.count;
          u.tokens = plus(u.tokens, p.tokens ?? null);
          u.cost = plus(u.cost, c);
        } else {
          u.before += p.count;
          u.oldTokens = plus(u.oldTokens, p.tokens ?? null);
          u.oldCost = plus(u.oldCost, c);
        }
        units.set(name, u);
      });
    }
    if (!history.length) revenue = cost = null;
    const view = overview(financial, today.slice(0, 7), history);
    const sides = new Map(financial.debts.map((d) => [d.ref, d.side]));
    for (const p of financial.payments)
      if (p.day >= start && p.day < today && !p.ref.startsWith('credit:'))
        net = round(net + (sides.get(p.invoice) === 'ar' ? p.amount : -p.amount));
    for (const f of forecast) {
      f.cost = plus(f.cost, cost !== null && history.length >= 7 ? round((cost * f.days) / history.length) : null);
      for (const b of view.balances)
        if (b.due >= today && b.due < addDaysStr(today, f.days)) {
          if (b.side === 'ar') f.incoming = round(f.incoming + b.left);
          else f.outgoing = round(f.outgoing + b.left);
        }
      f.net = round(f.incoming - f.outgoing);
    }
    return {
      slug,
      days: history.length,
      revenue,
      cost,
      profit: revenue === null || cost === null ? null : round(revenue - cost),
      net,
      ar: view.ar,
      ap: view.ap,
      overdue: view.overdue,
    };
  });
  const sum = (k: 'cost' | 'profit' | 'revenue' | 'net' | 'ar' | 'ap' | 'overdue') =>
    sites.length ? sites.reduce<Value>((n, r) => plus(n, r[k]), 0) : null;
  const rank = [...models.values()]
    .map((m) => {
      const profit = m.revenue === null || m.cost === null || m.model === '—' ? null : round(m.revenue - m.cost);
      return { ...m, profit, scenario: profit === null ? null : round(profit - (m.cost! * change) / 100) };
    })
    .sort((a, b) => (b.profit ?? -Infinity) - (a.profit ?? -Infinity));
  const prices = [...units.values()]
    .map((u) => {
      const before = u.oldTokens && u.oldCost !== null ? round((u.oldCost * 1e6) / u.oldTokens) : null;
      const after = u.tokens && u.cost !== null ? round((u.cost * 1e6) / u.tokens) : null;
      return {
        name: u.name,
        before,
        after,
        delta: before && after !== null ? round(100 * (after / before - 1)) : null,
      };
    })
    .sort((a, b) => Math.abs(b.delta ?? 0) - Math.abs(a.delta ?? 0));
  const profit = sum('profit'),
    cost = sum('cost');
  return {
    from: start,
    to: addDaysStr(today, -1),
    sites,
    forecast,
    rank,
    prices,
    totals: {
      profit,
      cost,
      revenue: sum('revenue'),
      net: sum('net'),
      ar: sum('ar'),
      ap: sum('ap'),
      overdue: sum('overdue'),
      scenario: profit === null || cost === null ? null : round(profit - (cost * change) / 100),
    },
  };
}
