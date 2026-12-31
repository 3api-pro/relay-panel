import { requireRoot } from './auth/rbac.js';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { SlidingWindowLimiter } from './auth/ratelimit.js';
import { eq, sql } from 'drizzle-orm';
import type { Config } from './config.js';
import type { Db } from './db/client.js';
import { alerts, jobs, sites } from './db/schema.js';
import * as sitesService from './sites/service.js';

/**
 * GET /metrics（规格 §9）——Prometheus 文本（version 0.0.4）。
 * 访问控制：合法 session（认证钩子挂的 req.ctx）或 Bearer RP_METRICS_TOKEN。
 * 输出 sites/jobs/alerts 三组 DB 计数 + rp_site_up / rp_usage24h_cost
 * 两组快照指标（读 sites/service.ts 的 latestSnapshotCache，不新发探测请求）。
 */

/** G1 契约：sites/service.ts 导出 latestSnapshotCache（slug → 最近一次快照摘要） */
interface SnapshotLite {
  ok: boolean;
  cost24h?: number;
}

/**
 * 经 namespace 活绑定读取，导出缺失时（G1 未装配的裁剪构建）退化为空——
 * 指标组仍输出 HELP/TYPE 头，只是无样本行。
 */
function snapshotCache(): ReadonlyMap<string, SnapshotLite> | undefined {
  const mod = sitesService as unknown as { latestSnapshotCache?: Map<string, SnapshotLite> };
  return mod.latestSnapshotCache;
}

export interface MetricsRoutesDeps {
  config: Config;
  db: Db;
}

/** label 值转义（Prometheus 文本格式要求：反斜杠、双引号、换行） */
function escapeLabel(v: string): string {
  return v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

/** 定长（sha256 后）timing-safe 比较，长度差异不泄露 */
function tokenMatches(header: string | undefined, expected: string): boolean {
  if (!header || !header.startsWith('Bearer ')) return false;
  const presented = header.slice('Bearer '.length);
  const a = createHash('sha256').update(presented, 'utf8').digest();
  const b = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(a, b);
}

function lines(name: string, help: string, rows: { labels: Record<string, string>; value: number }[]): string {
  const out = [`# HELP ${name} ${help}`, `# TYPE ${name} gauge`];
  for (const r of rows) {
    const labelStr = Object.entries(r.labels)
      .map(([k, v]) => `${k}="${escapeLabel(v)}"`)
      .join(',');
    out.push(`${name}{${labelStr}} ${r.value}`);
  }
  return out.join('\n');
}

export function registerMetricsRoutes(app: FastifyInstance, deps: MetricsRoutesDeps): void {
  const { config, db } = deps;

  // Fixed labels only, no URLs, credentials or visitor IDs. Scrape before restart.
  const event = z.enum(['welcome', 'demo_click', 'invite_click', 'signup_view', 'billing_view',
    'guide_existing','guide_local','guide_step','community_click','release_click','choose_free', 'choose_pro', 'choose_scale', 'install_open', 'install_copy', 'install_confirmed', 'pr_click', 'issue_click']);
  const input = z.object({ event }).strict();
  const counts = new Map<string, number>();
  const pending = new Map<string,number>()
  const increment = (key: string) => {
    counts.set(key,(counts.get(key)??0)+1)
    if(!config.demo){
      const bucket='growth:'+new Date().toISOString().slice(0,10)+':'+key
      pending.set(bucket,(pending.get(bucket)??0)+1)
    }
  }
  let inflight:Promise<void>|undefined
  function flush(){
    if(inflight)return inflight
    const batch=Object.fromEntries(pending)
    pending.clear()
    if(!Object.keys(batch).length)return Promise.resolve()
    inflight=db.query(`insert into app_settings(key,value)
      select key,jsonb_build_object('n',value::bigint) from jsonb_each_text($1::jsonb)
      on conflict(key) do update set value=jsonb_build_object('n',(app_settings.value->>'n')::bigint+(excluded.value->>'n')::bigint),updated_at=now()`,[JSON.stringify(batch)])
      .then(()=>{}).catch(()=>{for(const [k,n] of Object.entries(batch))pending.set(k,n+(pending.get(k)??0))}).finally(()=>{inflight=undefined})
    return inflight
  }
  const timer=setInterval(flush,60000)
  timer.unref()
  app.addHook('onClose',async()=>{clearInterval(timer);await inflight;await flush()})
  app.get('/api/admin/operations/acquisition',async req=>{
    requireRoot(req.ctx!)
    if(config.demo||req.ctx!.memberId)return {}
    await inflight;await flush()
    const rows=await db.query<{event:string;n:number}>(`select split_part(key,':',3) event,sum((value->>'n')::bigint)::float8 n
      from app_settings where key like 'growth:%' and split_part(key,':',2)>=to_char(current_date-29,'YYYY-MM-DD') group by 1`)
    return Object.fromEntries(rows.map(r=>[r.event,r.n]))
  })
  const limits = new SlidingWindowLimiter();
  app.post('/api/public/events', { bodyLimit: 128 }, async (req, reply) => {
    const parsed = input.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send();
    if (limits.tooMany(req.ip, 60000, 300)) return reply.code(429).send();
    limits.record(req.ip);
    increment(parsed.data.event);
    return reply.code(204).send();
  });
  app.addHook('onResponse', async (req, reply) => {
    if (req.method !== 'POST' || reply.statusCode < 200 || reply.statusCode >= 300) return;
    if (req.routeOptions.url === '/api/sites/adopt') increment('site_connected');
    if (req.routeOptions.url === '/api/auth/signup') increment('signup_success');
    if (req.routeOptions.url === '/api/demo/login') increment('demo_success');
  });

  app.get('/metrics', async (req, reply) => {
    const bearerOk = config.metricsToken !== undefined && tokenMatches(req.headers.authorization, config.metricsToken);
    // 全局指标含全租户 slug/24h 成本/计数，operator 会话读到会破坏 canAccessSite 隔离——
    // session 访问路径加角色门：仅 root/viewer 可读，operator 一律 403。
    const sessionOk = req.ctx?.role === 'root' || req.ctx?.role === 'viewer';
    if (!sessionOk && !bearerOk) {
      // 有 session 但角色不足 → 403（无权）；无凭据 → 401（未授权）
      return req.ctx ? reply.code(403).send({ error: '无权访问' }) : reply.code(401).send({ error: '未授权' });
    }

    const [siteRows, jobRows, alertRows] = await Promise.all([
      db.orm
        .select({ status: sites.status, n: sql<number>`count(*)::int` })
        .from(sites)
        .groupBy(sites.status),
      db.orm
        .select({ status: jobs.status, n: sql<number>`count(*)::int` })
        .from(jobs)
        .groupBy(jobs.status),
      db.orm
        .select({ severity: alerts.severity, n: sql<number>`count(*)::int` })
        .from(alerts)
        .where(eq(alerts.status, 'open'))
        .groupBy(alerts.severity),
    ]);

    // 快照缓存（G1 维护）按 slug 排序保证输出稳定；不在此发起任何实时探测
    const snapshots = [...(snapshotCache()?.entries() ?? [])].sort(([a], [b]) => a.localeCompare(b));
    const upRows = snapshots.map(([slug, snap]) => ({ labels: { slug }, value: snap.ok ? 1 : 0 }));
    const costRows = snapshots
      .filter(([, snap]) => typeof snap.cost24h === 'number' && Number.isFinite(snap.cost24h))
      .map(([slug, snap]) => ({ labels: { slug }, value: snap.cost24h as number }));

    const body = [
      lines(
        'rp_sites_total',
        'Sites by status',
        siteRows.map((r) => ({ labels: { status: r.status }, value: r.n })),
      ),
      lines(
        'rp_jobs_total',
        'Jobs by status',
        jobRows.map((r) => ({ labels: { status: r.status }, value: r.n })),
      ),
      lines(
        'rp_alerts_open',
        'Open alerts by severity',
        alertRows.map((r) => ({ labels: { severity: r.severity }, value: r.n })),
      ),
      '# HELP rp_acquisition_total Anonymous entry events and successful requests since process start',
      '# TYPE rp_acquisition_total counter',
      ...[...event.options, 'signup_success', 'demo_success'].map(key =>
        `rp_acquisition_total{event="${key}"} ${counts.get(key) ?? 0}`),
      lines('rp_site_up', 'Site reachability from latest snapshot (1=up)', upRows),
      lines('rp_usage24h_cost', 'Site 24h usage cost from latest snapshot', costRows),
    ].join('\n');

    return reply.type('text/plain; version=0.0.4; charset=utf-8').send(`${body}\n`);
  });
}
