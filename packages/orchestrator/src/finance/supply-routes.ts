import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { ApiError, requireRoot } from '../auth/rbac.js';
import { writeAudit } from '../audit.js';
import { locked, readState, saveState } from '../db/state.js';
import { sites } from '../db/schema.js';
import { decryptSecret, encryptSecret } from '../secrets.js';
import { beijingTodayStr, addDaysStr, type CrmDeps } from '../customers/service.js';
import { date, dates, round } from './books.js';
import { jobKey, journal } from './book-store.js';
import { command, executeInTransaction, reject } from './settlement.js';
import { period } from './period.js';
import { portfolio, type Source } from './portfolio.js';
import { fetchCosts, type Provider } from './provider.js';

const key = 'procurement.v1',
  path = '/api/customers/supply';
const id = z.string().uuid(),
  money = z.number().min(0).max(1e9),
  channel = z.string().regex(/^[1-9]\d{0,18}$/);
const fields = {
  name: z.string().trim().min(1).max(60),
  balance: money,
  budget: money,
  target: z.number().int().min(1).max(90),
  secret: z
    .string()
    .trim()
    .min(10)
    .max(1024)
    .regex(/^[!-~]+$/)
    .optional(),
};
const input = z.discriminatedUnion('op', [
  z
    .object({
      op: z.literal('create'),
      ...fields,
      provider: z.enum(['openai', 'anthropic']),
      scope: z.string().regex(/^[a-zA-Z0-9_-]{3,100}$/),
      site: z.string().min(1),
      channel,
    })
    .strict(),
  z.object({ op: z.literal('edit'), id, ...fields, enabled: z.boolean() }).strict(),
  z.object({ op: z.literal('sync'), id, from: date, to: date }).strict(),
  z
    .object({
      op: z.literal('post'),
      id,
      day: date,
      local: date,
      amount: money.positive(),
      basis: z.enum(['tokens', 'requests', 'usage']),
    })
    .strict(),
  z.object({ op: z.literal('request'), id, amount: money.positive() }).strict(),
  z.object({ op: z.literal('review'), id, order: id, approve: z.boolean() }).strict(),
]);
type Invoice = { day: string; amount: number; local?: string; ref?: string; disputed?: number };
type Order = {
  id: string;
  month: string;
  amount: number;
  by: number;
  status: 'pending' | 'approved' | 'rejected';
  reviewer?: number;
  reviewedAt?: number;
};
type Account = {
  id: string;
  name: string;
  provider: Provider;
  scope: string;
  site: string;
  siteId: number;
  channel: string;
  cipher: string;
  enabled: boolean;
  balance: number;
  budget: number;
  target: number;
  updated: number;
  invoices: Invoice[];
  orders: Order[];
  synced?: number;
};
type Store = { accounts: Account[] };
export function publicAccount(a: Account, today: string) {
  const { cipher, siteId, ...safe } = a;
  const recent = a.invoices.filter((i) => i.day >= addDaysStr(today, -31) && i.day <= addDaysStr(today, -2));
  const month = today.slice(0, 7);
  const committed = round(
    a.orders.filter((o) => o.month === month && o.status !== 'rejected').reduce((n, o) => n + o.amount, 0),
  );
  const remaining = Math.max(0, round(a.budget - committed));
  const avg =
    recent.length >= 7 && !recent.some((i) => i.disputed !== undefined || i.amount < 0)
      ? round(recent.reduce((n, i) => n + i.amount, 0) / recent.length)
      : null;
  const stale = Date.now() - a.updated > 7 * 86400000 || !recent.some((i) => i.day >= addDaysStr(today, -4));
  const days = avg ? Math.floor(a.balance / avg) : null;
  const authorized = a.orders
    .filter((o) => o.status === 'approved' && (o.reviewedAt ?? 0) >= a.updated)
    .reduce((n, o) => n + o.amount, 0);
  const need = avg === null ? null : Math.max(0, round(avg * a.target - a.balance - authorized));
  const pending = a.orders.some((o) => o.month === month && o.status === 'pending');
  const risk = !a.enabled
    ? 'disabled'
    : a.invoices.some((i) => i.disputed !== undefined)
      ? 'dispute'
      : stale
        ? 'stale'
        : avg === null
          ? 'coverage'
          : !remaining
            ? 'budget'
            : pending
              ? 'pending'
              : need! > remaining
                ? 'shortfall'
                : 'ok';
  return {
    ...safe,
    remaining,
    committed,
    avg,
    days,
    need,
    risk,
    suggested: ['ok', 'shortfall'].includes(risk) ? Math.min(remaining, need ?? 0) : 0,
  };
}
export function registerSupply(app: FastifyInstance, deps: CrmDeps) {
  const { db, config } = deps;
  const load = () => readState<Store>(db, key, { accounts: [] });
  app.get(path, async (req, reply) => {
    requireRoot(req.ctx!);
    const q = z
      .object({
        view: z.enum(['procurement', 'analytics']).optional(),
        change: z.coerce.number().min(-100).max(500).default(10),
      })
      .safeParse(req.query);
    if (!q.success) throw new ApiError(400, '调价幅度无效');
    const today = beijingTodayStr(),
      days = dates(addDaysStr(today, -30), addDaysStr(today, -1));
    const active = await db.orm.select().from(sites).where(eq(sites.status, 'active'));
    const input: Source[] = [],
      failed: string[] = [];
    const procurement = q.data.view === 'procurement';
    for (const site of procurement ? [] : active) {
      try {
        const data = await period(deps, site, days, true);
        input.push({ slug: site.slug, engine: site.engine, ...data });
      } catch {
        failed.push(site.slug);
      }
    }
    const stored = q.data.view === 'analytics' ? { accounts: [] as Account[] } : await load();
    const refs = new Map<number, Set<string>>();
    for (const a of stored.accounts) {
      const periodData = input.find((i) => i.slug === a.site);
      if (!refs.has(a.siteId))
        refs.set(a.siteId, new Set((periodData?.items ?? (await journal(db, a.siteId))).map((i) => i.ref)));
      for (const inv of a.invoices)
        if (inv.ref && !refs.get(a.siteId)!.has(inv.ref)) {
          delete inv.ref;
          delete inv.local;
          if (inv.disputed !== undefined) {
            inv.amount = inv.disputed;
            delete inv.disputed;
          }
        }
    }
    if (config.demo && active.length && q.data.view !== 'analytics') {
      stored.accounts.push({
        id: 'demo',
        name: 'Demo · OpenAI',
        site: active[0]!.slug,
        siteId: active[0]!.id,
        channel: '1',
        scope: 'proj_demo',
        provider: 'openai',
        cipher: '',
        balance: 20,
        target: 14,
        budget: 200,
        enabled: true,
        updated: Date.now(),
        invoices: days.map((day, i) => ({ day, amount: 5 + (i % 3) })),
        orders: [],
      });
    }
    reply.header('Cache-Control', 'private, no-store');
    return {
      demo: config.demo,
      today,
      failed,
      accounts: stored.accounts.map((a) => publicAccount(a, today)),
      ...(procurement
        ? { sites: active.map((s) => ({ slug: s.slug })), from: days[0], to: days.at(-1) }
        : portfolio(input, today, q.data.change)),
    };
  });
  app.post(path, async (req) => {
    const ctx = req.ctx!;
    requireRoot(ctx);
    if (config.demo) throw new ApiError(403, '演示只读');
    const parsed = input.safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, '采购参数无效');
    const c = parsed.data,
      today = beijingTodayStr(),
      month = today.slice(0, 7);
    const master = config.secretKey;
    let fetched: Invoice[] | undefined, version: number | undefined;
    if (c.op === 'sync') {
      if (c.from < '2000-01-01' || c.to < c.from || c.to > addDaysStr(today, -2) || c.to > addDaysStr(c.from, 30))
        reject('仅同步已结束并预留一天延迟的 UTC 账期，最多 31 天');
      const a = (await load()).accounts.find((a) => a.id === c.id);
      if (!master || !a?.enabled) reject('未配置密钥或账户已停用');
      version = a.updated;
      try {
        fetched = await fetchCosts(a.provider, a.scope, decryptSecret(a.cipher, master), c.from, c.to);
      } catch {
        throw new ApiError(502, '供应商账单读取失败，请检查管理密钥、范围及账期');
      }
      if (!fetched.length) reject('未返回账期');
    }
    return locked(db, key, async (tx) => {
      const stored = await readState<Store>(tx, key, { accounts: [] });
      const account = c.op === 'create' ? undefined : stored.accounts.find((a) => a.id === c.id);
      const [site] = await tx.orm
        .select()
        .from(sites)
        .where(eq(sites.slug, c.op === 'create' ? c.site : (account?.site ?? '')));
      if (!site || site.status !== 'active' || (c.op !== 'create' && account?.siteId !== site.id))
        reject('无有效站点或账户');
      let subject = account?.id;
      if (c.op === 'create') {
        if (!master || !c.secret) reject('需要服务端加密配置与管理密钥');
        if (stored.accounts.some((a) => a.provider === c.provider && a.scope === c.scope))
          reject('该项目或工作区已绑定');
        if (!c.scope.startsWith(c.provider === 'openai' ? 'proj_' : 'wrkspc_')) reject('请填写项目或工作区 ID');
        subject = randomUUID();
        const { secret, op, ...values } = c;
        stored.accounts.push({
          ...values,
          id: subject,
          siteId: site.id,
          cipher: encryptSecret(c.secret, master),
          updated: Date.now(),
          enabled: true,
          orders: [],
          invoices: [],
        });
      } else {
        const a = account!;
        const view = publicAccount(a, today);
        if (c.op === 'edit') {
          if (c.budget < view.committed) reject('新预算低于当月已占用额度');
          if (c.secret) {
            if (!master) reject('缺少加密配置');
            a.cipher = encryptSecret(c.secret, master);
          }
          Object.assign(a, {
            name: c.name,
            balance: c.balance,
            budget: c.budget,
            target: c.target,
            enabled: c.enabled,
            updated: Date.now(),
          });
        } else if (c.op === 'review') {
          const o = a.orders.find((o) => o.id === c.order);
          if (!o || o.status !== 'pending' || o.by === ctx.operatorId) reject('需由另一位 root 复核待审批申请');
          if (c.approve) {
            const fresh = publicAccount({ ...a, orders: a.orders.filter((x) => x.id !== o.id) }, today);
            if (o.month !== month || o.amount > fresh.suggested) reject('预算或补款需求已变化');
          }
          o.status = c.approve ? 'approved' : 'rejected';
          o.reviewer = ctx.operatorId;
          o.reviewedAt = Date.now();
        } else {
          if (!a.enabled) reject('账户已停用');
          if (c.op === 'request') {
            if (round(c.amount) <= 0 || round(c.amount) > view.suggested)
              reject('额度不足、资料过期或已有待审批申请');
            a.orders.push({
              id: randomUUID(),
              by: ctx.operatorId,
              month,
              amount: round(c.amount),
              status: 'pending',
            });
          }
          if (c.op === 'sync') {
            if (a.updated !== version) reject('账户已变更，请刷新');
            for (const row of fetched!) {
              const old = a.invoices.find((i) => i.day === row.day);
              if (!old) a.invoices.push(row);
              else if (old.local && old.amount !== row.amount) old.disputed = row.amount;
              else {
                old.amount = row.amount;
                delete old.disputed;
              }
            }
            a.synced = Date.now();
          }
          if (c.op === 'post') {
            if (tx.kind === 'pg')
              await tx.orm.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${jobKey(site.id)}, 0))`);
            const inv = a.invoices.find((i) => i.day === c.day);
            if (inv?.ref) {
              if (!(await journal(tx, site.id)).some((i) => i.ref === inv.ref)) {
                delete inv.ref;
                delete inv.local;
                if (inv.disputed !== undefined) {
                  inv.amount = inv.disputed;
                  delete inv.disputed;
                }
              }
            }
            if (
              !inv ||
              inv.amount !== c.amount ||
              inv.local ||
              inv.disputed !== undefined ||
              Math.abs(Date.parse(c.day) - Date.parse(c.local)) > 86400000
            )
              reject('账单已变更或入账日不匹配');
            const ref = 'api-' + a.id + '-' + inv.day;
            const result = await executeInTransaction(
              tx,
              site,
              ctx.email,
              ctx.operatorId,
              command.parse({
                op: 'import',
                rows: [
                  { ref, channel: a.channel, day: c.local, amount: c.amount, currency: 'USD', basis: c.basis },
                ],
              }),
            );
            if (!result?.changed) reject('账单号冲突');
            inv.local = c.local;
            inv.ref = ref;
          }
        }
      }
      await saveState(tx, key, stored);
      const { secret, ...payload } = { secret: undefined as string | undefined, ...c };
      await writeAudit(tx, {
        actor: ctx.email,
        siteId: site.id,
        action: 'supply.' + c.op,
        payload: { ...payload, id: subject },
        ok: true,
      });
      return { ok: true, count: fetched?.length };
    });
  });
}
