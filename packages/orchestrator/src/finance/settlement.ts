import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { date, dates, round, weight, quote, closeDay, type Book, type Posting } from './books.js';
import { readState, saveState } from '../db/state.js';
import type { Db } from '../db/client.js';
import type { SiteRow } from '../db/schema.js';
import { ApiError } from '../auth/rbac.js';
import { beijingTodayStr } from '../customers/service.js';
import { writeAudit } from '../audit.js';
import { books, journal, journalKey, lockSite, reprice } from './book-store.js';

const ref = z.string().regex(/^[a-zA-Z0-9_.-]{1,64}$/),
  month = z.string().regex(/^20\d\d-(0[1-9]|1[0-2])$/),
  amount = z
    .number()
    .positive()
    .max(1e9)
    .refine((v) => round(v) > 0);
const bill = z
  .object({
    ref,
    day: date,
    channel: z.string().regex(/^[1-9]\d{0,18}$/),
    model: z.string().trim().min(1).max(256).optional(),
    basis: z.enum(['tokens', 'usage', 'requests']),
    currency: z.string().regex(/^[A-Z]{3}$/),
    amount,
    due: date.optional(),
  })
  .strict();
const debt = z
  .object({
    ref,
    day: date,
    due: date,
    party: z.string().trim().min(1).max(80),
    side: z.enum(['ar', 'ap']),
    amount,
  })
  .strict();
const cash = z.object({ ref, day: date, invoice: ref, amount }).strict();
const config = z
  .object({ fx: z.boolean(), inbox: z.boolean(), brief: z.boolean(), margin: z.number().min(-100).max(100) })
  .strict();
export const command = z.discriminatedUnion('op', [
  z.object({ op: z.literal('import'), rows: z.array(bill).min(1).max(500) }).strict(),
  z.object({ op: z.literal('close'), month, confirm: month }).strict(),
  z.object({ op: z.literal('reverse'), ref, day: date, reason: z.string().trim().min(1).max(200) }).strict(),
  z.object({ op: z.literal('debt'), row: debt }).strict(),
  z.object({ op: z.literal('cash'), row: cash }).strict(),
  z.object({ op: z.literal('settings'), config }).strict(),
]);
type State = {
  ignored?: string[];
  config: z.infer<typeof config>;
  owner: number;
  closed: { month: string; actor: string; time: number; profit: number }[];
  debts: z.infer<typeof debt>[];
  payments: z.infer<typeof cash>[];
  reversed: { ref: string; day: string; reason: string }[];
  last?: string;
  fxDay?: string;
  error?: string;
};
export const prefix = 'settle.v1.';
export const state = (db: Db, id: number) =>
  readState<State>(db, prefix + id, {
    config: { fx: false, inbox: false, brief: false, margin: 10 },
    owner: 0,
    closed: [],
    debts: [],
    payments: [],
    reversed: [],
  });
export function reject(msg: string): never {
  throw new ApiError(409, msg);
}
export function unlocked(s: State, from: string, to = from) {
  if (s.closed.some((c) => c.month >= from.slice(0, 7) && c.month <= to.slice(0, 7)))
    reject('期间已锁账，请在开放期间冲销');
}
export function monthEnd(m: string) {
  return new Date(Date.UTC(+m.slice(0, 4), +m.slice(5), 0)).toISOString().slice(0, 10);
}
export function overview(s: State, m: string, rows: Book[]) {
  const end = monthEnd(m) < beijingTodayStr() ? monthEnd(m) : beijingTodayStr();
  let incoming = 0,
    outgoing = 0,
    ar = 0,
    ap = 0,
    overdue = 0,
    billed = 0,
    collected = 0;
  const transactions = new Map<string, number>();
  for (const p of s.payments)
    if (p.day <= end) transactions.set(p.invoice, (transactions.get(p.invoice) ?? 0) + p.amount);
  const current = new Map<string, number>();
  for (const p of s.payments)
    if (p.day.startsWith(m) && p.day <= end && !p.ref.startsWith('credit:'))
      current.set(p.invoice, (current.get(p.invoice) ?? 0) + p.amount);
  const balances = s.debts
    .filter((d) => d.day <= end)
    .map((d) => {
      const paid = transactions.get(d.ref) ?? 0;
      if (d.side === 'ar') incoming += current.get(d.ref) ?? 0;
      else outgoing += current.get(d.ref) ?? 0;
      const left = round(d.amount - paid);
      if (d.side === 'ar') {
        ar += left;
        billed += d.amount;
        collected += paid;
        if (d.due < end) overdue += left;
      } else ap += left;
      return { ...d, left, late: d.due < end && left > 0 };
    });
  const alerts = rows
    .filter(
      (r) =>
        r.profit !== null && (r.profit < 0 || (r.charge! > 0 && (r.profit * 100) / r.charge! < s.config.margin)),
    )
    .map((r) => r.day);
  return {
    ...s,
    balances,
    alerts,
    locked: s.closed.some((c) => c.month === m),
    ar: round(ar),
    ap: round(ap),
    overdue: round(overdue),
    incoming: round(incoming),
    outgoing: round(outgoing),
    net: round(incoming - outgoing),
    recovery: billed ? round((collected * 100) / billed) : null,
  };
}
export async function execute(
  db: Db,
  site: SiteRow,
  actor: string,
  owner: number,
  c: z.infer<typeof command>,
  automatic = false,
) {
  const id = site.id,
    today = beijingTodayStr();
  return lockSite(db, id, async (tx) => {
    const s = await state(tx, id),
      items = await journal(tx, id);
    if (automatic && (!s.config.inbox || s.owner !== owner)) return;
    const check = (d: string) => {
      if (d < '2000-01-01' || d >= today) reject('仅允许已结束的自然日');
      unlocked(s, d);
    };
    let changed = 0;
    if (c.op === 'settings') {
      s.config = c.config;
      s.owner = owner;
      s.error = '';
    }
    if (c.op === 'close') {
      const end = monthEnd(c.month);
      if (c.confirm !== c.month || end >= today) reject('确认月份有误或月份未结束');
      unlocked(s, end);
      const days = dates(c.month + '-01', end),
        rows = await books(tx, id, days);
      if (
        rows.length !== days.length ||
        rows.some((r) => r.profit === null || r.issues.includes('unchecked') || r.issues.includes('mismatch'))
      )
        reject('请完成全月采集、成本核算及对账');
      s.closed.push({
        month: c.month,
        actor,
        time: Date.now(),
        profit: round(rows.reduce((n, r) => n + r.profit!, 0)),
      });
    }
    if (c.op === 'debt' || c.op === 'cash') {
      const r = c.row;
      check(r.day);
      if ([...s.debts, ...s.payments, ...items].some((d) => d.ref === r.ref)) reject('编号重复');
      if ('invoice' in r) {
        const d = s.debts.find((d) => d.ref === r.invoice);
        if (
          !d ||
          r.day < d.day ||
          round(s.payments.filter((p) => p.invoice === r.invoice).reduce((n, p) => n + p.amount, 0) + r.amount) >
            d.amount
        )
          reject('账款不存在、日期错误或超额核销');
        s.payments.push({ ...r, amount: round(r.amount) });
      } else {
        if (r.due < r.day) reject('到期日早于入账日');
        s.debts.push({ ...r, amount: round(r.amount) });
      }
    }
    if (c.op === 'import') {
      const dirty = new Set<string>();
      const rawDays = new Map<string, Book>();
      for (const b of c.rows) {
        if (automatic && s.ignored?.includes(b.ref)) continue;
        const old = items.find((i) => i.ref === b.ref);
        if (old) {
          if (
            old.kind === 'purchase' &&
            old.model === b.model &&
            old.channel === b.channel &&
            old.basis === b.basis &&
            old.day === b.day &&
            old.currency === b.currency &&
            old.amount === b.amount &&
            s.debts.find((d) => d.ref === b.ref)?.due === (b.due ?? b.day)
          )
            continue;
          reject('采购单号冲突 ' + b.ref);
        }
        check(b.day);
        if (
          (b.due && b.due < b.day) ||
          s.debts.some((d) => d.ref === b.ref) ||
          s.payments.some((d) => d.ref === b.ref) ||
          items.some(
            (i) =>
              i.kind === 'purchase' &&
              i.day === b.day &&
              i.channel === b.channel &&
              (!b.model || !i.model || b.model === i.model),
          )
        )
          reject('重复采购范围或到期日无效 ' + b.ref);
        const rate = quote(items, b.currency, b.day);
        if (!rate || round(rate * b.amount) <= 0 || rate * b.amount > 1e9) reject('缺少有效汇率 ' + b.currency);
        if (!rawDays.has(b.day)) {
          const [raw] = await books(tx, id, [b.day]);
          if (raw) rawDays.set(b.day, raw);
        }
        const raw = rawDays.get(b.day);
        const parts = raw?.parts.filter((p) => p.channel === b.channel && (!b.model || p.model === b.model)) ?? [];
        const weights = parts.map((p) => weight(p, b.basis));
        if (weights.some((v) => v === null) || !weights.some((v) => v! > 0))
          reject('没有匹配用量或缺少分摊数据，请补采 ' + b.ref);
        items.push({ ...b, kind: 'purchase', actor, time: Date.now(), rate });
        s.debts.push({
          ref: b.ref,
          day: b.day,
          due: b.due ?? b.day,
          party: b.channel,
          side: 'ap',
          amount: round(rate * b.amount),
        });
        dirty.add(b.day);
        changed++;
      }
      if (!changed) return { changed };
      for (const day of dirty)
        await reprice(
          tx,
          site,
          items,
          items.find((i) => i.kind === 'purchase' && i.day === day)!,
        );
    }
    if (c.op === 'reverse') {
      check(c.day);
      const src = items.find((i) => i.ref === c.ref);
      if (
        !src ||
        src.reversal ||
        !['purchase', 'income', 'subscription'].includes(src.kind) ||
        s.reversed.some((r) => r.ref === c.ref) ||
        c.day <= (src.end ?? src.day)
      )
        reject('原凭证不可冲销');
      const days = dates(src.day, src.end ?? src.day);
      if (days.some((d) => !s.closed.some((x) => x.month === d.slice(0, 7)))) reject('请先完成原凭证期间月结');
      const [target] = await books(tx, id, [c.day]);
      if (!target) reject('请先采集冲销日');
      const side = src.kind === 'purchase' ? 'cost' : 'charge';
      const amounts = new Map<string, number>();
      for (const r of await books(tx, id, days)) {
        const zero = closeDay(
          r,
          items.map((i) => (i === src ? { ...i, amount: 0 } : i)),
          site.engine,
        );
        for (const l of r.lines) {
          const delta = round(l[side]! - zero.lines.find((x) => x.user === l.user)![side]!);
          if (delta) amounts.set(l.user, round((amounts.get(l.user) ?? 0) + delta));
        }
      }
      if (
        !amounts.size ||
        round([...amounts.values()].reduce((a, b) => a + b, 0)) !== round(src.amount * src.rate)
      )
        reject('原凭证分摊金额不一致');
      const payable = s.debts.find((d) => d.ref === src.ref);
      if (payable) {
        const paid = round(s.payments.filter((p) => p.invoice === src.ref).reduce((a, b) => a + b.amount, 0));
        if (s.payments.some((p) => p.invoice === src.ref && p.day > c.day)) reject('冲销日早于付款日');
        s.payments.push({
          ref: 'credit:' + src.ref,
          invoice: src.ref,
          day: c.day,
          amount: round(payable.amount - paid),
        });
        if (paid)
          s.debts.push({
            ref: 'refund-' + randomUUID(),
            party: payable.party,
            side: 'ar',
            amount: paid,
            day: c.day,
            due: c.day,
          });
      }
      for (const [user, amount] of amounts)
        items.push({
          kind: 'income',
          user,
          ref: 'rev:' + src.ref + ':' + user,
          day: c.day,
          amount,
          rate: 1,
          currency: 'USD',
          actor,
          time: Date.now(),
          reversal: { ref: src.ref, side },
        });
      s.reversed.push({ ref: c.ref, day: c.day, reason: c.reason });
      await reprice(tx, site, items, items.at(-1)!);
      changed++;
    }
    if (changed) await saveState(tx, journalKey(id), { items });
    await saveState(tx, prefix + id, s);
    await writeAudit(tx, { actor, siteId: id, action: 'settle.' + c.op, payload: c, ok: true });
    return { changed };
  });
}
