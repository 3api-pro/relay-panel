import { state, unlocked, overview, execute, command } from './settlement.js';
import { automate } from './automation.js';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ApiError, requireRoot } from '../auth/rbac.js';
import { csvCell } from '../billing/aftercare.js';
import { writeAudit } from '../audit.js';
import { saveState } from '../db/state.js';
import { sites } from '../db/schema.js';
import { addDaysStr, beijingTodayStr, type CrmDeps } from '../customers/service.js';
import { date, dates, posting, quote, plus, combine, closeDay, type Book, type Posting } from './books.js';
import {
  jobKey,
  worker,
  clientFor,
  collectDay,
  books,
  enqueue,
  journal,
  journalKey,
  getJob,
  lockSite,
  reprice,
} from './book-store.js';

const path = '/api/customers/books/:slug';
type Route = { Params: { slug: string } };
const monthSchema = z.object({
  month: z.string().regex(/^20\d\d-(0[1-9]|1[0-2])$/),
  csv: z.enum(['1']).optional(),
});
const range = z.object({ from: date, to: date, auto: z.boolean() }).strict();
const change = z.union([z.object({ void: z.string().min(1), time: z.number().int() }).strict(), posting]);
function invalid(msg: string): never {
  throw new ApiError(400, msg);
}

export function summarize(rows: Book[], days: string[]) {
  const missing = days.filter((d) => !rows.some((r) => r.day === d));
  const sum = (key: 'charge' | 'cost' | 'profit') =>
    rows.length ? rows.reduce<number | null>((n, r) => plus(n, r[key]), 0) : null;
  return {
    missing,
    charge: sum('charge'),
    cost: sum('cost'),
    profit: sum('profit'),
    matched: rows.filter(
      (r) => !r.issues.includes('unchecked') && !r.issues.includes('mismatch') && r.profit !== null,
    ).length,
    mismatches: rows.filter((r) => r.issues.includes('mismatch')).length,
    customers: [...combine(rows.flatMap((r) => r.lines)).values()],
  };
}
export function registerBooks(app: FastifyInstance, deps: CrmDeps) {
  const { db, config } = deps;
  let running: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (!config.demo && !running)
      running = automate(deps)
        .catch(() => console.warn('settlement job failed'))
        .finally(() => {
          running = undefined;
        });
  }, 300000);
  timer.unref();
  app.addHook('onClose', async () => {
    clearInterval(timer);
    await running;
  });
  const collector = worker(deps);
  app.addHook('onClose', collector.stop);
  async function siteFor(slug: string, write = false) {
    if (write && config.demo) throw new ApiError(403, '只读演示');
    const [site] = await db.orm.select().from(sites).where(eq(sites.slug, slug));
    if (!site || site.status === 'destroyed') throw new ApiError(404, '站点不存在');
    return site;
  }
  app.get<Route>(path, async (req, reply) => {
    const ctx = req.ctx!;
    requireRoot(ctx);
    const site = await siteFor(req.params.slug);
    const input = monthSchema.safeParse(req.query);
    if (!input.success) invalid('月份无效');
    const start = input.data.month + '-01',
      today = beijingTodayStr();
    const end = new Date(Date.UTC(+start.slice(0, 4), +start.slice(5, 7), 0)).toISOString().slice(0, 10);
    const days = dates(start, end < today ? end : addDaysStr(today, -1));
    const items = await journal(db, site.id);
    let rows = await books(db, site.id, days);
    if (config.demo) {
      const client = await clientFor(deps, site);
      rows = [];
      for (const day of days) {
        const raw = await collectDay(client, site, day, []);
        const base = { actor: 'demo', day, rate: 1, time: Date.now(), currency: 'USD' };
        const sample: Posting[] =
          site.engine === 'newapi'
            ? raw.parts.map((p) => ({
                ...base,
                kind: 'purchase',
                ref: day + '-' + p.channel,
                channel: p.channel,
                amount: 0.7,
              }))
            : [];
        const booked = closeDay(raw, sample, site.engine);
        sample.push({
          ...base,
          kind: 'statement',
          ref: 'demo-' + day,
          amount: (booked.charge ?? 0) + (day.endsWith('01') ? 1 : 0),
          cost: booked.cost ?? 0,
        });
        items.push(...sample);
        rows.push(closeDay(raw, sample, site.engine));
      }
    }
    const allocation = new Map<
      string,
      { channel: string; model: string; tokens: number | null; charge: number | null; requests: number }
    >();
    for (const r of rows)
      for (const p of r.parts) {
        const key = JSON.stringify([p.channel, p.model]);
        const a = allocation.get(key) ?? {
          channel: p.channel,
          model: p.model ?? '',
          tokens: 0,
          charge: 0,
          requests: 0,
        };
        a.tokens = plus(a.tokens, p.tokens ?? null);
        a.charge = plus(a.charge, p.charge);
        a.requests += p.count;
        allocation.set(key, a);
      }
    const summary = summarize(rows, days);
    const financial = await state(db, site.id);
    if (config.demo && days.length) {
      const day = days[0]!;
      financial.debts.push(
        { ref: 'DEMO-AR', day, due: day, amount: 100, side: 'ar', party: 'Acme' },
        { ref: 'DEMO-AP', day, due: day, amount: 40, side: 'ap', party: 'Upstream' },
      );
      financial.payments.push(
        { ref: 'DEMO-1', invoice: 'DEMO-AR', day, amount: 75 },
        { ref: 'DEMO-2', invoice: 'DEMO-AP', day, amount: 30 },
      );
      items.push({
        kind: 'fx',
        day,
        rate: 1,
        time: Date.now(),
        ref: 'sample',
        currency: 'CNY',
        amount: 0.14,
        actor: 'demo',
      });
    }
    reply.header('Cache-Control', 'private, no-store');
    if (input.data.csv) {
      if (!config.demo)
        await writeAudit(db, {
          actor: ctx.email,
          siteId: site.id,
          action: 'books.export',
          payload: { month: input.data.month },
          ok: true,
        });
      const output: unknown[][] = [
        [
          'day',
          'user_id',
          'requests',
          'revenue_usd',
          'cost_usd',
          'profit_usd',
          'revenue_gap_usd',
          'cost_gap_usd',
          'issues',
        ],
      ];
      for (const r of rows) {
        for (const l of r.lines) output.push([r.day, l.user, l.count, l.charge, l.cost, l.profit, '', '', '']);
        output.push([
          r.day,
          'TOTAL',
          r.scanned,
          r.charge,
          r.cost,
          r.profit,
          r.revenueGap,
          r.costGap,
          r.issues.join('|'),
        ]);
      }
      for (const d of summary.missing) output.push([d, 'MISSING']);
      output.push([
        input.data.month,
        'COLLECTED',
        rows.reduce((s, r) => s + r.scanned, 0),
        summary.charge,
        summary.cost,
        summary.profit,
      ]);
      return reply
        .header('Content-Disposition', 'attachment; filename="profit-' + input.data.month + '.csv"')
        .type('text/csv; charset=utf-8')
        .send('\uFEFF' + output.map((r) => r.map((x) => csvCell(x ?? '')).join(',')).join('\r\n'));
    }
    return {
      settlement: {
        allocation: [...allocation.values()],
        ...overview(financial, input.data.month, rows),
        inboxReady: true,
        inboxPath: process.env.RELAY_BILL_INBOX ? 'RELAY_BILL_INBOX' : 'RP_UPDATE_DIRECTORY/bill-inbox',
      },
      summary,
      items,
      job: await getJob(db, site.id),
      demo: config.demo,
      engine: site.engine,
      today,
      days: rows.map(({ parts, ...r }) => ({
        ...r,
        channels: [...new Set(parts.map((p) => p.channel).filter(Boolean))],
        subscriptions: [...new Set(parts.filter((p) => p.subscription).map((p) => p.user + '/' + p.subscription))],
      })),
    };
  });
  app.post<Route>(path + '/settlement', async (req) => {
    const ctx = req.ctx!;
    requireRoot(ctx);
    const site = await siteFor(req.params.slug, true);
    const parsed = command.safeParse(req.body);
    if (!parsed.success) invalid('结算参数或账单格式无效');
    return execute(db, site, ctx.email, ctx.operatorId, parsed.data);
  });
  app.post<Route>(path + '/collect', async (req, reply) => {
    const ctx = req.ctx!;
    requireRoot(ctx);
    const site = await siteFor(req.params.slug, true);
    const result = range.safeParse(req.body);
    if (!result.success) invalid('日期参数无效');
    const { from, to, auto } = result.data;
    if (from < '2000-01-01' || to >= beijingTodayStr() || to < from || to > addDaysStr(from, 365))
      invalid('仅支持已结束的自然日，每次至多 366 天');
    const job = await enqueue(db, site, ctx.email, from, to, auto);
    collector.tick();
    return reply.code(202).send(job);
  });
  app.post<Route>(path + '/stop', async (req) => {
    const ctx = req.ctx!;
    requireRoot(ctx);
    const site = await siteFor(req.params.slug, true);
    return lockSite(db, site.id, async (tx) => {
      const job = await getJob(tx, site.id);
      await saveState(tx, jobKey(site.id), { ...job, auto: false, cursor: '', error: '', lease: '', until: 0 });
      await writeAudit(tx, { actor: ctx.email, siteId: site.id, action: 'books.stop', ok: true });
      return { ok: true };
    });
  });
  app.post<Route>(path + '/entries', async (req) => {
    const ctx = req.ctx!;
    requireRoot(ctx);
    const site = await siteFor(req.params.slug, true);
    const body = change.safeParse(req.body);
    if (!body.success) invalid('凭证参数无效');
    return lockSite(db, site.id, async (tx) => {
      const items = await journal(tx, site.id);
      const settlement = await state(tx, site.id);
      const entry = body.data;
      let affected: Posting;
      if ('void' in entry) {
        const i = items.findIndex((x) => x.ref === entry.void && x.time === entry.time);
        if (i < 0) throw new ApiError(409, '凭证已变更');
        if (
          items[i]!.reversal ||
          items[i]!.actor === 'system:ecb' ||
          settlement.payments.some((p) => p.invoice === entry.void)
        )
          throw new ApiError(409, '自动汇率、冲销或已核销凭证不可撤销');
        if (items[i]!.basis) (settlement.ignored ??= []).push(entry.void);
        settlement.debts = settlement.debts.filter((d) => d.ref !== entry.void);
        await saveState(tx, 'settle.v1.' + site.id, settlement);
        affected = items.splice(i, 1)[0]!;
      } else {
        const { kind, day, currency, end } = entry;
        if (day < '2000-01-01' || day >= beijingTodayStr()) invalid('请使用已结束的自然日');
        if ([...items, ...settlement.debts, ...settlement.payments].some((x) => x.ref === entry.ref))
          throw new ApiError(409, '凭证编号已存在');
        if (kind !== 'subscription' && end) invalid('非订阅凭证不支持结束日');
        if (
          kind === 'fx' &&
          (currency === 'USD' ||
            entry.amount <= 0 ||
            items.some((x) => x.kind === 'fx' && x.day === day && x.currency === currency))
        )
          invalid('汇率无效或重复');
        if (
          kind === 'purchase' &&
          (site.engine !== 'newapi' ||
            !entry.channel ||
            items.some((x) => x.kind === kind && x.day === day && x.channel === entry.channel))
        )
          invalid('仅允许每个 New API 渠道每天一张采购凭证');
        if (kind === 'statement' && (entry.cost == null || items.some((x) => x.kind === kind && x.day === day)))
          invalid('缺少对账成本或日期重复');
        if (kind === 'subscription' && (!end || end < day || end > addDaysStr(day, 365) || !entry.user))
          invalid('订阅需指定客户、起止日期，最长 366 天');
        if (kind === 'income' && !entry.user) invalid('缺少客户');
        const rate = kind === 'fx' ? 1 : quote(items, currency, day);
        if (!rate || entry.amount * rate > 1e9 || (entry.cost ?? 0) * rate > 1e9)
          invalid('缺少生效汇率或金额越界');
        affected = { ...entry, rate, actor: ctx.email, time: Date.now() };
        items.push(affected);
      }
      unlocked(settlement, affected.day, affected.end);
      await saveState(tx, journalKey(site.id), { items });
      if (affected.kind !== 'fx') await reprice(tx, site, items, affected);
      await writeAudit(tx, {
        actor: ctx.email,
        siteId: site.id,
        action: 'void' in entry ? 'books.void' : 'books.post',
        payload: { entry: affected },
        ok: true,
      });
      return { ok: true };
    });
  });
}
