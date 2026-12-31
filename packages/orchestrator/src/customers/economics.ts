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
  limited?: boolean;
  entries: Map<string, Entry>;
  complete: boolean;
  unassigned: number;
  scanned: number;
};
const money = (v: number | null) => (v !== null && Number.isFinite(v) && v >= 0 ? v : null);
const plus = (a: number | null, b: number | null) => (a === null || b === null ? null : a + b);
export const round = (x: number) => Math.round(x * 1e8) / 1e8;

// Only pair charges and costs for an identical site/user and a complete date window.
export async function ledger(
  stats: EngineAdminClient['stats'],
  engine: string,
  from: string,
  to: string,
): Promise<Ledger> {
  const result: Ledger = { entries: new Map(), complete: false, unassigned: 0, scanned: 0 };
  const seen = new Set<string>();
  let total: number | undefined;
  try {
    for (let page = 1; page <= 100; page++) {
      const data =
        engine === 'sub2api' && stats.usageRecords
          ? await stats.usageRecords({ from, to, page })
          : stats.customerCharges
            ? await stats.customerCharges(from, to, page)
            : null;
      if (
        !data ||
        !Number.isSafeInteger(data.total) ||
        data.total < 0 ||
        (total !== undefined && total !== data.total)
      )
        return result;
      // Both billing adapters cap pages at 100 rows. Do not issue 99 more requests for an unusable partial report.
      if (data.total > 10000) return { ...result, limited: true };
      total = data.total;
      for (const r of data.items) {
        const time = Date.parse(r.createdAt);
        if (
          !r.id ||
          seen.has(r.id) ||
          !Number.isFinite(time) ||
          time < Date.parse(from + 'T00:00:00+08:00') ||
          time >= Date.parse(to + 'T00:00:00+08:00') + 86400000
        )
          return result;
        seen.add(r.id);
        result.scanned++;
        if (!r.userId) {
          result.unassigned++;
          continue;
        }
        const record = result.entries.get(r.userId) ?? {
          count: 0,
          charge: 0,
          cost: 0,
          subscription: false,
          latest: 0,
        };
        record.count++;
        record.latest = Math.max(record.latest, time);
        if ('billingType' in r) {
          record.subscription ||= r.billingType === 'subscription';
          record.charge = plus(
            record.charge,
            r.billingType === 'balance' && r.costUnit === 'USD' ? money(r.actualCost) : null,
          );
          record.cost = plus(record.cost, r.costUnit === 'USD' ? money(r.accountCost) : null);
        } else {
          record.charge = plus(record.charge, money(r.charge));
          record.cost = null;
        }
        result.entries.set(r.userId, record);
      }
      if (seen.size === total) {
        result.complete = result.unassigned === 0;
        break;
      }
      if (!data.items.length || seen.size > total) break;
    }
  } catch {
    /* Keep CRM available, but suppress every incomplete margin. */
  }
  return result;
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
    billing = await ledger(client.stats, site.engine, from, to);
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
    limited: billing.limited ?? false,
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
