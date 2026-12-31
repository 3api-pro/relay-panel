import { and, eq, like } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ApiError, requireRoot } from '../auth/rbac.js';
import { writeAudit } from '../audit.js';
import { appSettings, operators, sites } from '../db/schema.js';
import { locked, readState, saveState } from '../db/state.js';
import { queueNotification } from '../notifications/service.js';
import { beijingTodayStr, type CrmDeps } from './service.js';
import { csv, report } from './economics.js';

const prefix = 'crm.digest.v1.';
const filters = z.object({
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,63}$/),
  days: z.enum(['7', '30']).default('7'),
  target: z.coerce.number().int().min(0).max(95).default(20),
});
const preferences = z.object({ daily: z.boolean(), risk: z.boolean() }).strict();
type Subscription = z.infer<typeof preferences> & {
  operatorId: number;
  siteId: number;
  slug: string;
  last?: string;
};
const keyFor = (root: number, id: number) => prefix + root + '.' + id;

export async function sendReports(deps: CrmDeps) {
  const { db, config } = deps;
  if (config.demo) return;
  const today = beijingTodayStr();
  const prefs = await db.orm
    .select()
    .from(appSettings)
    .where(like(appSettings.key, prefix + '%'));
  for (const row of prefs) {
    const sub = row.value as Subscription;
    if (sub.last === today || !(sub.daily || sub.risk)) continue;
    try {
      const [root] = await db.orm
        .select({ id: operators.id })
        .from(operators)
        .where(and(eq(operators.id, sub.operatorId), eq(operators.role, 'root'), eq(operators.status, 'active')));
      if (!root) continue;
      const data = await report(deps, sub.slug, 7, 0.2);
      if (data.siteId !== sub.siteId) continue;
      await locked(db, row.key, async (tx) => {
        const live = await readState<Subscription | null>(tx, row.key, null);
        if (!live || live.last === today) return;
        const t = data.totals;
        if (live.daily || (live.risk && t.highRisk)) {
          const alert = live.risk && t.highRisk > 0;
          const text = [
            data.from + ' — ' + data.to + ' · ' + t.customers + ' 位客户，高价值流失风险 ' + t.highRisk + ' 位。',
            '可核算 ' + t.matched + ' 位，亏损 ' + t.loss + ' 位。',
            t.profit === null ? '毛利数据不足。' : '可核算毛利 USD ' + t.profit.toFixed(2) + '。',
            '进入客户经营报表查看明细。',
          ].join('\n');
          await queueNotification(tx, config, {
            operatorId: root.id,
            category: 'alerts',
            key: row.key + '.' + today,
            subject: sub.slug + (alert ? ' · 高价值客户流失预警' : ' · 客户经营日报'),
            body: text,
          });
        }
        await saveState(tx, row.key, { ...live, last: today });
      });
    } catch {
      console.warn('[crm] 客户日报采集失败，稍后重试');
    }
  }
}

export function registerReports(app: FastifyInstance, deps: CrmDeps) {
  const { db, config } = deps;
  app.get('/api/customers/report', async (req, reply) => {
    const ctx = req.ctx!;
    requireRoot(ctx);
    const input = filters.extend({ format: z.enum(['json', 'csv']).default('json') }).safeParse(req.query);
    if (!input.success) throw new ApiError(400, '报表参数错误');
    const { slug, days, target, format } = input.data;
    const data = await report(deps, slug, days === '7' ? 7 : 30, target / 100);
    reply.header('Cache-Control', 'private, no-store');
    if (format === 'csv') {
      if (!config.demo)
        await writeAudit(db, {
          actor: ctx.email,
          siteId: data.siteId,
          action: 'customers.export',
          payload: { days, target },
          ok: true,
        });
      return reply
        .header('Content-Disposition', 'attachment; filename="customers-' + slug + '-' + data.to + '.csv"')
        .type('text/csv; charset=utf-8')
        .send(csv(data));
    }
    const pref = await readState(db, keyFor(ctx.operatorId, data.siteId), { daily: false, risk: false });
    return { ...data, daily: pref.daily, risk: pref.risk };
  });
  app.put<{ Params: { slug: string } }>('/api/customers/report/:slug', async (req) => {
    const ctx = req.ctx!;
    requireRoot(ctx);
    if (config.demo) throw new ApiError(403, '只读演示');
    const input = preferences.safeParse(req.body);
    if (!input.success) throw new ApiError(400, '通知参数错误');
    const [site] = await db.orm.select().from(sites).where(eq(sites.slug, req.params.slug));
    if (!site || site.status === 'destroyed') throw new ApiError(404, '站点不存在');
    const key = keyFor(ctx.operatorId, site.id);
    await locked(db, key, async (tx) => {
      const old = await readState<Subscription | null>(tx, key, null);
      await saveState(tx, key, {
        ...old,
        operatorId: ctx.operatorId,
        siteId: site.id,
        slug: site.slug,
        ...input.data,
      });
      await writeAudit(tx, {
        actor: ctx.email,
        siteId: site.id,
        action: 'customers.subscribe',
        payload: input.data,
        ok: true,
      });
    });
    return { ok: true };
  });
  if (!config.demo) {
    let active: Promise<void> | undefined;
    const timer = setInterval(() => {
      if (active || new Date(Date.now() + 8 * 3600000).getUTCHours() < 9) return;
      active = sendReports(deps)
        .catch(() => app.log.warn('Customer reports failed'))
        .finally(() => {
          active = undefined;
        });
    }, 15 * 60000);
    timer.unref();
    app.addHook('onClose', async () => {
      clearInterval(timer);
      await active;
    });
  }
}
