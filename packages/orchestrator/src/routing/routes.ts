import { randomUUID } from 'node:crypto';
import { and, eq, like } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ApiError, requireRoot, type SessionCtx } from '../auth/rbac.js';
import { writeAudit } from '../audit.js';
import { appSettings, operators, sites, type SiteRow } from '../db/schema.js';
import { locked, readState, saveState } from '../db/state.js';
import type { SitesService, SitesServiceDeps } from '../sites/service.js';
import { circuit, hash, inventory, plan, values, type Plan, type Settings, type Values } from './plan.js';

const schema = z
  .object({
    model: z.string().max(200),
    budget: z.number().finite().min(0).max(1e9),
    breaker: z.boolean(),
    optimize: z.boolean(),
  })
  .strict();
const action = z.object({
  action: z.enum(['submit', 'approve', 'reject', 'rollback', 'check']),
  confirm: z.string(),
  revision: z.string(),
  settings: schema.optional(),
});
type Member = {
  id: string;
  identity: string;
  before: Values;
  expected: Values;
  target: Values;
  intent?: Values;
  fail: number;
  pass: number;
  open: boolean;
};
type Policy = {
  revision: string;
  slug: string;
  owner: number;
  siteId: number;
  requested: number;
  author: string;
  created: number;
  status: 'pending' | 'active' | 'stopped' | 'error' | 'rejected' | 'rolledBack';
  settings: Settings;
  members: Member[];
  lease?: string;
  until?: number;
  checked?: number;
  message?: string;
  log: { time: number; actor: string; event: string }[];
};
const prefix = 'routing.v1.';
const same = (a: Values, b: Values) =>
  a.enabled === b.enabled && a.weight === b.weight && a.priority === b.priority;
const revision = (p: Plan, s: Settings) =>
  hash([
    p.model,
    s.budget,
    s.breaker,
    s.optimize,
    p.blocked,
    p.candidates.map((c) => [c.identity, values(c.current), values(c.proposed), c.usable]),
  ]);
const conflict = (msg: string): never => {
  throw new ApiError(409, msg);
};
const automatic: SessionCtx = { operatorId: 0, email: 'system:routing', role: 'root' };

export function registerRouting(app: FastifyInstance, { db, config }: SitesServiceDeps, service: SitesService) {
  async function siteFor(slug: string) {
    const [site] = await db.orm.select().from(sites).where(eq(sites.slug, slug));
    if (!site || site.status === 'destroyed') throw new ApiError(404, '站点不存在');
    return site;
  }
  const load = (id: number) => readState<Policy | null>(db, prefix + id, null);
  async function simulate(ctx: SessionCtx, slug: string, settings: Settings) {
    const [data, history] = await Promise.all([
      service.routingData(ctx, slug),
      service.upstreamHistory(ctx, slug, 7, true),
    ]);
    const preview = plan(data, history, settings);
    if (history.engine === 'sub2api' && preview.spent === null) {
      const total = await service
        .routingSpend(
          ctx,
          slug,
          preview.candidates.map((c) => c.id),
        )
        .catch(() => null);
      if (total !== null) return plan(data, history, settings, total);
    }
    return preview;
  }

  // Claim in a short transaction. Never hold a database connection while contacting an upstream.
  async function operate(ctx: SessionCtx, site: SiteRow, input: z.infer<typeof action>) {
    const key = prefix + site.id,
      lease = randomUUID(),
      slug = site.slug;
    const { action: kind, settings } = input;
    if (config.demo || site.readonly || site.status !== 'active') throw new ApiError(403, '站点不可写');
    if (input.confirm !== slug) throw new ApiError(400, '请输入完整站点标识');
    const preview = kind === 'submit' && settings ? await simulate(ctx, slug, settings) : null;
    const policy = await locked(db, key, async (tx) => {
      const old = await readState<Policy | null>(tx, key, null);
      if ((old?.until ?? 0) > Date.now()) return conflict('策略正在执行');
      let p: Policy;
      if (kind === 'submit') {
        if (old && !['rejected', 'rolledBack'].includes(old.status)) return conflict('请先处理或回滚现有策略');
        if (
          !settings ||
          !preview ||
          !preview.model ||
          !preview.candidates.some((c) => c.usable) ||
          preview.candidates.length > 20 ||
          !preview.candidates.every((c) => /^[a-zA-Z0-9_-]{1,64}$/.test(c.id)) ||
          (!settings.breaker && !settings.optimize && !settings.budget)
        )
          throw new ApiError(400, '请选择有效策略和 1–20 个可识别渠道');
        if (settings.budget && preview.spent === null) return conflict('成本数据不完整');
        if (input.revision !== revision(preview, settings)) return conflict('模拟结果已变更，请刷新');
        p = {
          revision: randomUUID(),
          slug,
          owner: site.operatorId,
          siteId: site.id,
          requested: ctx.operatorId,
          author: ctx.email,
          created: Date.now(),
          status: 'pending',
          settings: { ...settings, model: preview.model },
          log: [],
          members: preview.candidates.map((c) => ({
            id: c.id,
            identity: c.identity,
            before: c.current,
            expected: c.current,
            target: c.proposed,
            fail: 0,
            pass: 0,
            open: false,
          })),
        };
      } else {
        if (!old || old.revision !== input.revision || old.owner !== site.operatorId || old.slug !== slug)
          return conflict('策略已变更');
        p = old;
        if (ctx === automatic && (p.checked ?? 0) > Date.now() - 55000) return conflict('本轮已执行');
        if (kind === 'approve' || kind === 'reject') {
          if (p.status !== 'pending') return conflict('申请已处理');
          if (kind === 'approve') {
            if (Date.now() - p.created > 3600000) return conflict('审批已过期，请拒绝后重新模拟');
            const roots = await tx.orm
              .select({ id: operators.id })
              .from(operators)
              .where(and(eq(operators.status, 'active'), eq(operators.role, 'root')));
            if (p.requested === ctx.operatorId && roots.length > 1) throw new ApiError(403, '需另一位管理员审批');
            p.status = 'active';
          } else p.status = 'rejected';
        } else if (kind === 'check' ? p.status !== 'active' : !['active', 'error', 'stopped'].includes(p.status))
          return conflict('策略状态不允许此操作');
      }
      if (kind !== 'submit' && kind !== 'reject') {
        p.lease = lease;
        p.until = Date.now() + 600000;
      }
      if (kind !== 'check') p.log.unshift({ actor: ctx.email, event: kind, time: Date.now() });
      await saveState(tx, key, p);
      await writeAudit(tx, {
        actor: ctx.email,
        siteId: site.id,
        action: 'routing.' + kind,
        ok: true,
        payload: { revision: p.revision, settings: p.settings },
      });
      return p;
    });
    if (policy.lease !== lease) return policy;
    const p = policy;
    async function persist(done = false) {
      await locked(db, key, async (tx) => {
        const state = await readState<Policy | null>(tx, key, null);
        if (state?.lease !== lease) return conflict('执行租约失效');
        if (done) {
          delete p.lease;
          delete p.until;
        } else p.until = Date.now() + 600000;
        p.log = p.log.slice(0, 50);
        await saveState(tx, key, p);
      });
    }
    async function change(m: Member, target: Values) {
      const fresh = await siteFor(slug);
      if (fresh.id !== site.id || fresh.operatorId !== p.owner || fresh.readonly || fresh.status !== 'active')
        return conflict('站点已变更');
      const live = inventory(await service.routingData(ctx, slug)).find((c) => c.id === m.id);
      if (!live || live.identity !== m.identity) return conflict('渠道身份已变更');
      if (m.intent && same(live.current, m.intent)) m.expected = m.intent;
      if (!same(live.current, m.expected)) return conflict('检测到人工修改，已暂停');
      delete m.intent;
      if (same(m.expected, target)) return;
      const patch: Values | Partial<Values> = {};
      if (m.expected.enabled !== target.enabled) patch.enabled = target.enabled;
      if (m.expected.weight !== target.weight && target.weight != null) patch.weight = target.weight;
      if (m.expected.priority !== target.priority && target.priority != null) patch.priority = target.priority;
      m.intent = target;
      await persist();
      await service.updateChannel(ctx, slug, m.id, patch);
      const row = (await service.listChannels(ctx, slug)).find((c) => c.id === m.id);
      if (!row || !same(row, target)) return conflict('渠道写入校验失败');
      await writeAudit(db, {
        siteId: site.id,
        actor: ctx.email,
        action: 'routing.change',
        ok: true,
        payload: { revision: p.revision, id: m.id, before: m.expected, after: target },
      });
      m.expected = target;
      delete m.intent;
      p.log.unshift({ time: Date.now(), actor: ctx.email, event: m.id + ' → ' + JSON.stringify(target) });
      await persist();
    }
    try {
      delete p.message;
      if (kind === 'rollback') {
        for (const m of [...p.members].reverse())
          if (m.intent || !same(m.expected, m.before)) await change(m, m.before);
        p.status = 'rolledBack';
      } else {
        const snapshot =
          kind === 'check' && !p.settings.budget
            ? {
                candidates: inventory(await service.routingData(ctx, slug))
                  .filter((c) => c.models.includes(p.settings.model))
                  .map((c) => ({ ...c, proposed: c.current })),
                blocked: false,
                spent: null,
              }
            : await simulate(ctx, slug, p.settings);
        if (
          snapshot.candidates.length !== p.members.length ||
          p.members.some(
            (m) => !snapshot.candidates.some((c) => c.identity === m.identity && same(c.current, m.expected)),
          )
        )
          return conflict('渠道配置已变化，请重新模拟');
        if (p.settings.budget && snapshot.spent === null) return conflict('成本数据不完整，策略暂停');
        if (
          kind === 'approve' &&
          p.members.some((m) => !same(m.target, snapshot.candidates.find((c) => c.id === m.id)!.proposed))
        )
          return conflict('审批方案与实时模拟不一致');
        if (snapshot.blocked) p.status = 'stopped';
        const checks = new Map<string, boolean>();
        if (p.settings.breaker && !snapshot.blocked) {
          for (const m of p.members)
            if (m.before.enabled) {
              const test = await service.testChannel(ctx, slug, m.id, p.settings.model);
              checks.set(m.id, test.ok);
            }
        }
        for (const m of p.members) {
          if (!m.before.enabled) continue;
          const c = snapshot.candidates.find((r) => r.id === m.id)!;
          if (checks.has(m.id)) {
            const backup = snapshot.candidates.some(
              (b) =>
                b.id !== m.id &&
                b.usable &&
                checks.get(b.id) &&
                b.protocol === c.protocol &&
                c.groups.length > 0 &&
                c.groups.every((g) => b.groups.includes(g)) &&
                c.models.every((model) => b.models.includes(model)),
            );
            Object.assign(m, circuit(m, checks.get(m.id)!, backup));
          }
          const target = { ...m.target, enabled: !snapshot.blocked && !m.open };
          if (!same(m.expected, target) || m.intent) await change(m, target);
        }
        p.checked = Date.now();
      }
    } catch (err) {
      p.status = 'error';
      p.message =
        err instanceof ApiError && err.statusCode === 409 ? err.message : '策略执行异常，请检查渠道状态并回滚';
      p.log.unshift({ actor: ctx.email, time: Date.now(), event: p.message });
      await writeAudit(db, {
        actor: ctx.email,
        siteId: site.id,
        action: 'routing.error',
        ok: false,
        payload: { revision: p.revision },
      });
    } finally {
      await persist(true);
    }
    return p;
  }

  app.get<{ Params: { slug: string } }>('/api/routing/:slug', async (req, reply) => {
    const ctx = req.ctx!;
    requireRoot(ctx);
    const site = await siteFor(req.params.slug);
    const current = await load(site.id);
    const q = req.query as Record<string, string>;
    const input = schema.safeParse({
      model: q.model ?? current?.settings.model ?? '',
      budget: Number(q.budget ?? current?.settings.budget ?? 0),
      breaker: q.breaker == null ? (current?.settings.breaker ?? true) : q.breaker === 'true',
      optimize: q.optimize == null ? (current?.settings.optimize ?? true) : q.optimize === 'true',
    });
    if (!input.success) throw new ApiError(400, '策略参数无效');
    const preview = await simulate(ctx, site.slug, input.data);
    return reply
      .header('Cache-Control', 'no-store')
      .send({
        preview,
        current,
        settings: { ...input.data, model: preview.model },
        revision: revision(preview, input.data),
        readonly: config.demo || site.readonly || site.status !== 'active',
      });
  });
  app.post<{ Params: { slug: string } }>('/api/routing/:slug', async (req, reply) => {
    const ctx = req.ctx!;
    requireRoot(ctx);
    const input = action.safeParse(req.body);
    if (!input.success) throw new ApiError(400, '策略参数无效');
    const result = await operate(ctx, await siteFor(req.params.slug), input.data);
    if (result.status === 'error') return reply.code(409).send({ error: result.message });
    return result;
  });

  let running = false;
  async function tick() {
    if (running || config.demo) return;
    running = true;
    try {
      const rows = await db.orm
        .select()
        .from(appSettings)
        .where(like(appSettings.key, prefix + '%'));
      for (const row of rows) {
        const p = row.value as Policy;
        if (p.status !== 'active' || (p.until ?? 0) > Date.now() || (p.checked ?? 0) > Date.now() - 55000)
          continue;
        try {
          await operate(automatic, await siteFor(p.slug), {
            action: 'check',
            confirm: p.slug,
            revision: p.revision,
          });
        } catch {
          app.log.warn('Routing check skipped');
        }
      }
    } finally {
      running = false;
    }
  }
  if (!config.demo) {
    const timer = setInterval(() => void tick().catch(() => app.log.error('Routing scheduler failed')), 60000);
    timer.unref();
    app.addHook('onClose', async () => {
      clearInterval(timer);
    });
  }
}
