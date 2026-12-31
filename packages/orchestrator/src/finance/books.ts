import type { EngineAdminClient } from '@relay-panel/adapter-core';
import { z } from 'zod';
import { addDaysStr } from '../customers/service.js';

export const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((s) => Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s);
const code = z.string().regex(/^[A-Z]{3}$/);
const amount = z.number().finite().min(0).max(1e9);
export const posting = z
  .object({
    kind: z.enum(['fx', 'purchase', 'subscription', 'income', 'statement']),
    day: date,
    end: date.optional(),
    currency: code,
    amount,
    cost: amount.optional(),
    ref: z
      .string()
      .trim()
      .regex(/^[a-zA-Z0-9_.-]{1,64}$/),
    user: z
      .string()
      .regex(/^[1-9]\d{0,18}$/)
      .optional(),
    channel: z
      .string()
      .regex(/^[1-9]\d{0,18}$/)
      .optional(),
  })
  .strict();
export type Posting = z.infer<typeof posting> & {
  model?: string | undefined;
  basis?: 'tokens' | 'usage' | 'requests';
  reversal?: { ref: string; side: 'cost' | 'charge' };
  rate: number;
  actor: string;
  time: number;
};
export type Part = {
  day: string;
  user: string;
  channel: string;
  model?: string;
  tokens?: number | null;
  subscription: string;
  count: number;
  latest: number;
  charge: number | null;
  cost: number | null;
};
export type Daily = { day: string; parts: Part[]; scanned: number; time: number };
export type Line = {
  user: string;
  count: number;
  latest: number;
  subscription: boolean;
  charge: number | null;
  cost: number | null;
  profit: number | null;
};
const scale = 1e8;
export const round = (x: number) => Math.round(x * scale) / scale;
export const plus = (a: number | null, b: number | null) => (a === null || b === null ? null : round(a + b));
function valid(n: number | null) {
  return n != null && Number.isFinite(n) && n >= 0 ? n : null;
}
export async function scan(stats: EngineAdminClient['stats'], engine: string, from: string, to: string) {
  const ids = new Set<string>(),
    groups = new Map<string, Part>();
  let total: number | undefined;
  for (let page = 1; ; page++) {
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
      (total !== undefined && data.total !== total) ||
      ('page' in data && data.page !== page)
    )
      throw new Error('pagination');
    total = data.total;
    for (const r of data.items) {
      if (!r.id || ids.has(r.id) || !r.userId || !/^[1-9]\d{0,18}$/.test(r.userId)) throw new Error('identity');
      ids.add(r.id);
      const time = Date.parse(r.createdAt),
        day = new Date(time + 28800000).toISOString().slice(0, 10);
      if (day < from || day > to) throw new Error('range');
      const usage = 'billingType' in r;
      const channel = usage ? (r.accountId ?? '') : (r.channelId ?? '');
      const subscription = usage && r.billingType === 'subscription' ? r.subscriptionId || '?' : '';
      const model = r.model ?? '';
      const tokens = r.tokens;
      const key = JSON.stringify([day, r.userId, channel, subscription, model]);
      const part = groups.get(key) ?? {
        day,
        user: r.userId,
        channel,
        model,
        tokens: 0,
        subscription,
        count: 0,
        latest: 0,
        charge: 0,
        cost: 0,
      };
      part.count++;
      part.tokens = plus(
        part.tokens ?? null,
        typeof tokens === 'number' && Number.isSafeInteger(tokens) && tokens >= 0 ? tokens : null,
      );
      part.latest = Math.max(part.latest, time);
      part.charge = plus(
        part.charge,
        usage
          ? subscription
            ? 0
            : r.billingType === 'balance' && r.costUnit === 'USD'
              ? valid(r.actualCost)
              : null
          : valid(r.charge),
      );
      part.cost = plus(part.cost, usage && r.costUnit === 'USD' ? valid(r.accountCost) : null);
      groups.set(key, part);
    }
    if (ids.size === total) break;
    if (!data.items.length || ids.size > total) throw new Error('incomplete');
  }
  return { parts: [...groups.values()], scanned: ids.size };
}

const span = (from: string, to: string) => 1 + (Date.parse(to) - Date.parse(from)) / 86400000;
// Allocate a fixed amount by cumulative shares so rounding residuals stay in the invoice.
export function share(total: number, offset: number, count: number, size: number) {
  return round(round(total * ((offset + count) / size)) - round(total * (offset / size)));
}
export function quote(items: Posting[], currency: string, day: string) {
  if (currency === 'USD') return 1;
  return items
    .filter((i) => i.kind === 'fx' && i.currency === currency && i.day <= day)
    .sort((a, b) => b.day.localeCompare(a.day))[0]?.amount;
}
export function weight(p: Part, basis: Posting['basis']) {
  return basis === 'tokens' ? (p.tokens ?? null) : basis === 'usage' ? p.charge : p.count;
}
export function closeDay(
  raw: Daily,
  items: Posting[],
  engine: string,
  observe?: (p: Part, cost: number | null) => void,
) {
  const day = raw.day;
  const lines = new Map<string, Line>(),
    issues = new Set<string>();
  const daily = items.filter((i) => i.day === day);
  const subscriptions = items.filter((i) => i.kind === 'subscription' && i.day <= day && day <= (i.end ?? i.day));
  function line(user: string) {
    let row = lines.get(user);
    if (!row) {
      row = { user, count: 0, latest: 0, subscription: false, charge: 0, cost: 0, profit: null };
      lines.set(user, row);
    }
    return row;
  }
  const pools = new Map<
    string,
    { amount: number; total: number; offset: number; basis: Posting['basis']; invalid: boolean }
  >();
  const poolKey = (channel: string, model = '') => JSON.stringify([channel, model]);
  for (const i of daily)
    if (i.kind === 'purchase')
      pools.set(poolKey(i.channel!, i.model), {
        amount: round(i.amount * i.rate),
        total: 0,
        offset: 0,
        basis: i.basis,
        invalid: false,
      });
  const find = (p: Part) => pools.get(poolKey(p.channel, p.model)) ?? pools.get(poolKey(p.channel));
  for (const p of raw.parts) {
    const pool = find(p);
    if (!pool) continue;
    const w = weight(p, pool.basis);
    if (w === null) pool.invalid = true;
    else pool.total += w;
  }
  for (const p of [...raw.parts].sort((a, b) => a.user.localeCompare(b.user))) {
    const row = line(p.user);
    row.count += p.count;
    row.latest = Math.max(row.latest, p.latest);
    row.charge = plus(row.charge, p.charge);
    if (p.subscription) {
      row.subscription = true;
      if (!subscriptions.some((i) => i.user === p.user && i.ref === p.subscription)) {
        row.charge = null;
        issues.add('subscription');
      }
    }
    let cost = p.cost;
    const pool = find(p);
    if (pool) {
      const w = weight(p, pool.basis);
      cost = pool.invalid || !pool.total || w === null ? null : share(pool.amount, pool.offset, w, pool.total);
      pool.offset += w ?? 0;
    } else if (engine === 'newapi') cost = null;
    observe?.(p, cost);
    row.cost = plus(row.cost, cost);
  }
  for (const pool of pools.values()) if (!pool.total) issues.add('unusedPurchase');
  for (const i of daily)
    if (i.reversal) {
      const row = line(i.user!);
      row[i.reversal.side] = plus(row[i.reversal.side], -round(i.amount * i.rate));
    }
  for (const i of [...subscriptions, ...daily.filter((x) => x.kind === 'income' && !x.reversal)]) {
    const row = line(i.user!);
    if (i.kind === 'subscription') row.subscription = true;
    const value = round(i.amount * i.rate);
    row.charge = plus(
      row.charge,
      i.kind === 'income' ? value : share(value, span(i.day, day) - 1, 1, span(i.day, i.end!)),
    );
  }
  let charge: number | null = 0,
    cost: number | null = 0;
  for (const r of lines.values()) {
    if (r.charge === null) issues.add('revenue');
    if (r.cost === null) issues.add('cost');
    r.profit = r.charge !== null && r.cost !== null ? round(r.charge - r.cost) : null;
    if (r.profit !== null && r.profit < 0) issues.add('loss');
    charge = plus(charge, r.charge);
    cost = plus(cost, r.cost);
  }
  if (issues.has('unusedPurchase')) cost = null;
  const statement = daily.find((i) => i.kind === 'statement');
  const revenueGap = statement && charge !== null ? round(charge - statement.amount * statement.rate) : null;
  const costGap = statement && cost !== null ? round(cost - statement.cost! * statement.rate) : null;
  if (!statement) issues.add('unchecked');
  if ((revenueGap !== null && Math.abs(revenueGap) >= 0.01) || (costGap !== null && Math.abs(costGap) >= 0.01))
    issues.add('mismatch');
  return {
    ...raw,
    lines: [...lines.values()],
    charge,
    cost,
    profit: charge !== null && cost !== null ? round(charge - cost) : null,
    revenueGap,
    costGap,
    issues: [...issues],
  };
}
export type Book = ReturnType<typeof closeDay>;
export function dates(from: string, to: string) {
  const result: string[] = [];
  for (let d = from; d <= to; d = addDaysStr(d, 1)) result.push(d);
  return result;
}
export function combine(lines: Line[]) {
  const map = new Map<string, Line>();
  for (const row of lines) {
    const old = map.get(row.user);
    if (!old) {
      map.set(row.user, { ...row });
      continue;
    }
    old.count += row.count;
    old.latest = Math.max(old.latest, row.latest);
    old.subscription ||= row.subscription;
    old.charge = plus(old.charge, row.charge);
    old.cost = plus(old.cost, row.cost);
    old.profit = plus(old.profit, row.profit);
  }
  return map;
}
