import { scan, dates, combine, closeDay, type Posting, type Book } from '../finance/books.js';
import { books, journal } from '../finance/book-store.js';
import type { EngineAdminClient, EngineKind, SiteCustomerRecord } from '@relay-panel/adapter-core';
import { eq } from 'drizzle-orm';
import { ApiError } from '../auth/rbac.js';
import { makeCredentialStoreV2 } from '../credstore.js';
import { sites } from '../db/schema.js';
import {
  addDaysStr,
  beijingTodayStr,
  churnAssess,
  detectDrop,
  instOf,
  loadSnapshotHistory,
  readCrmConfig,
  tierOf,
  type CrmDeps,
} from './service.js';

type Entry = { count: number; charge: number | null; cost: number | null; subscription: boolean; latest: number };
type Ledger = {
  entries: Map<string, Entry>;
  complete: boolean;
  unassigned: number;
  scanned: number;
};
export const round = (x: number) => Math.round(x * 1e8) / 1e8;

// Only pair charges and costs for an identical site/user and a complete date window.
export async function ledger(
  stats: EngineAdminClient['stats'],
  engine: string,
  from: string,
  to: string,
  saved: Book[] = [],
  items: Posting[] = [],
): Promise<Ledger> {
  try {
    const missing = dates(from, to).filter((d) => !saved.some((b) => b.day === d));
    const all = [...saved];
    if (missing.length) {
      const periods = saved.length ? missing.map((day) => [day, day] as const) : [[from, to] as const];
      for (const [start, end] of periods) {
        const raw = await scan(stats, engine, start, end);
        for (const day of dates(start, end)) {
          const parts = raw.parts.filter((p) => p.day === day);
          all.push(
            closeDay(
              { day, parts, time: Date.now(), scanned: parts.reduce((s, p) => s + p.count, 0) },
              items,
              engine,
            ),
          );
        }
      }
    }
    return {
      complete: true,
      unassigned: 0,
      scanned: all.reduce((n, b) => n + b.scanned, 0),
      entries: combine(all.flatMap((b) => b.lines)),
    };
  } catch {
    return { complete: false, unassigned: 0, scanned: 0, entries: new Map() };
  }
}

export function economics(entry: Entry | undefined, complete: boolean, target: number) {
  const charge = complete && entry?.charge != null ? round(entry.charge) : null;
  const cost = complete && entry?.cost != null ? round(entry.cost) : null;
  const profit = charge !== null && cost !== null ? round(charge - cost) : null;
  const margin = charge && profit !== null ? round(profit / charge) : null;
  const floor = cost !== null ? Math.ceil((cost * 100) / (1 - target) - 1e-9) / 100 : null;
  const uplift = floor !== null && charge && profit !== null && profit < 0 ? round(floor / charge - 1) : null;
  return { charge, cost, profit, margin, floor, uplift };
}

export async function report(deps: CrmDeps, slug: string, days: 7 | 30, target: number) {
  const [site] = await deps.db.orm.select().from(sites).where(eq(sites.slug, slug));
  if (!site || site.status === 'destroyed') throw new ApiError(404, '站点不存在');
  const today = beijingTodayStr(),
    from = addDaysStr(today, -days),
    to = addDaysStr(today, -1);
  const cfg = await readCrmConfig(deps.db);
  let customers: SiteCustomerRecord[], billing: Ledger;
  try {
    const client = await deps.adapters[site.engine as EngineKind].connect(
      instOf(site),
      makeCredentialStoreV2(deps.db, deps.config),
    );
    if (!client.users.listAll) throw new Error();
    customers = await client.users.listAll({ includeSubscriptions: true });
    if (
      new Set(customers.map((c) => c.userId)).size !== customers.length ||
      customers.some((c) => !Number.isSafeInteger(c.userId) || c.userId <= 0)
    )
      throw new Error();
    billing = await ledger(
      client.stats,
      site.engine,
      from,
      to,
      await books(deps.db, site.id, dates(from, to)),
      await journal(deps.db, site.id),
    );
  } catch {
    throw new ApiError(502, '无法读取本站客户');
  }
  const history = await loadSnapshotHistory(deps.db, [slug], addDaysStr(today, -2 * cfg.dropWindowDays - 5));
  const now = Date.now();
  const rows = customers
    .filter((c) => c.role === 'user')
    .map((c) => {
      const e = billing.complete ? billing.entries.get(String(c.userId)) : undefined;
      const drop = detectDrop(history.get(slug + ':' + c.userId) ?? [], cfg);
      const last = Math.max(
        e?.latest ?? 0,
        Date.parse(c.lastActiveAt ?? '') || 0,
        Date.parse(c.lastUsedAt ?? '') || 0,
      );
      const inactiveDays = last ? Math.max(0, Math.floor((now - last) / 86400000)) : null;
      const age = (now - Date.parse(c.createdAt ?? '')) / 86400000;
      const reasons = churnAssess(
        last ? { lastActiveAt: new Date(last).toISOString() } : {},
        drop,
        cfg,
        now,
      ).reasons;
      const stage =
        c.status === 'disabled'
          ? 'disabled'
          : inactiveDays !== null && inactiveDays >= 2 * cfg.churnInactiveDays
            ? 'dormant'
            : reasons.length
              ? 'risk'
              : age >= 0 && age < 7
                ? 'new'
                : last
                  ? 'active'
                  : 'unknown';
      const amounts = economics(e, billing.complete, target);
      const value = Math.max(c.totalRecharged ?? 0, amounts.charge ?? 0);
      const tier = c.totalRecharged == null && amounts.charge == null ? 'unknown' : tierOf(value, cfg);
      return {
        id: c.userId,
        customer: c.email || c.username || '#' + c.userId,
        stage,
        tier,
        reasons,
        inactiveDays,
        highRisk: tier === 'big' && reasons.length > 0 && c.status === 'active',
        subscription: e?.subscription ?? false,
        requests: billing.complete ? (e?.count ?? 0) : null,
        ...amounts,
      };
    })
    .sort(
      (a, b) =>
        Number(b.highRisk) - Number(a.highRisk) || (a.profit ?? Infinity) - (b.profit ?? Infinity) || a.id - b.id,
    );
  const matched = rows.filter((r) => r.profit !== null);
  const totals = {
    customers: rows.length,
    highRisk: rows.filter((r) => r.highRisk).length,
    loss: matched.filter((r) => r.profit! < 0).length,
    matched: matched.length,
    charge: matched.length ? round(matched.reduce((n, r) => n + r.charge!, 0)) : null,
    cost: matched.length ? round(matched.reduce((n, r) => n + r.cost!, 0)) : null,
    profit: matched.length ? round(matched.reduce((n, r) => n + r.profit!, 0)) : null,
  };
  return {
    siteId: site.id,
    slug,
    from,
    to,
    days,
    target,
    rows,
    totals,

    complete: billing.complete,
    scanned: billing.scanned,
    unassigned: billing.unassigned,
    demo: deps.config.demo,
    engine: site.engine,
  };
}
export type Report = Awaited<ReturnType<typeof report>>;

export function csv(data: Report) {
  function encode(v: unknown) {
    let s = String(v ?? '');
    if (typeof v === 'string' && /^[\s\u0000-\u001f]*[=+@-]/.test(s)) s = "'" + s;
    return '"' + s.replaceAll('"', '""') + '"';
  }
  return (
    '\uFEFF' +
    [
      [
        'site',
        'from',
        'to',
        'customer_id',
        'customer',
        'stage',
        'value',
        'high_risk',
        'risk_reasons',
        'requests',
        'complete',
        'subscription_usage',
        'charge_usd',
        'cost_usd',
        'gross_profit_usd',
        'margin',
        'target_margin',
        'target_revenue_usd',
        'suggested_uplift',
      ],
      ...data.rows.map((r) => [
        data.slug,
        data.from,
        data.to,
        r.id,
        r.customer,
        r.stage,
        r.tier,
        r.highRisk,
        r.reasons.join('|'),
        r.requests,
        data.complete,
        r.subscription,
        r.charge,
        r.cost,
        r.profit,
        r.margin,
        data.target,
        r.floor,
        r.uplift,
      ]),
    ]
      .map((row) => row.map(encode).join(','))
      .join('\r\n')
  );
}
