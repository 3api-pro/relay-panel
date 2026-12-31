import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import type { Config } from '../config.js';
import type { Db } from '../db/client.js';
import { ApiError, requireWrite, requireRoot } from '../auth/rbac.js';

const widget = z.enum(['stats', 'operations', 'grid', 'alerts']);
export const dashboard = z
  .object({
    order: z
      .array(widget)
      .length(4)
      .refine((v) => new Set(v).size === 4),
    stats: z.boolean(),
    operations: z.boolean(),
    grid: z.boolean(),
    alerts: z.boolean(),
    pin: z.string().max(128),
    interval: z.union([z.literal(0), z.literal(30), z.literal(60), z.literal(300)]),
  })
  .strict();
const max = 100;
export function observe(client: { query: Function }) {
  const recent: { id: string; operation: string; ms: number; at: string; failed: boolean }[] = [];
  let count = 0,
    slow = 0,
    errors = 0;
  const run = client.query.bind(client);
  client.query = async (...args: unknown[]) => {
    const start = performance.now();
    let failed = false;
    try {
      return await run(...args);
    } catch (e) {
      failed = true;
      errors++;
      throw e;
    } finally {
      count++;
      const ms = Math.round(performance.now() - start);
      if (ms >= 250) slow++;
      if (failed || ms >= 250) {
        const arg = args[0] as { text?: string };
        const sql = String(typeof arg === 'string' ? arg : (arg?.text ?? ''))
          .replace(/'[^']*'|\$?\d+/g, '?')
          .replace(/\s+/g, ' ');
        const operation =
          /^\s*(SELECT|UPDATE|INSERT|DELETE|WITH|BEGIN|COMMIT|ROLLBACK)\b/i.exec(sql)?.[1]?.toUpperCase() ??
          'OTHER';
        recent.unshift({
          id: createHash('sha256').update(sql).digest('hex').slice(0, 12),
          operation,
          ms,
          at: new Date().toISOString(),
          failed,
        });
        if (recent.length > max) recent.pop();
      }
    }
  };
  return () => ({ count, errors, slow, recent: recent.slice() });
}
export function registerInsights(app: FastifyInstance, db: Db, config: Config) {
  app.get('/api/migration/inventory', async (req, reply) => {
    if (!req.ctx || req.ctx.teamRole) throw new ApiError(403, 'Owner only');
    requireWrite(req.ctx);
    reply.header('Cache-Control', 'no-store');
    if (config.demo) return { items: [], skipped: 0 };
    const sites = await db.query<{ label: string; engine: string; base_url: string }>(
      "select label,engine,base_url from sites where operator_id=$1 and status='active' and managed='external' and engine in ('newapi','sub2api') order by id",
      [req.ctx.operatorId],
    );
    const items = sites.flatMap(({ label, engine, base_url }) => {
      try {
        const parsed = new URL(base_url);
        if (
          parsed.protocol === 'https:' &&
          !parsed.username &&
          !parsed.password &&
          !parsed.search &&
          !parsed.hash &&
          parsed.pathname === '/'
        )
          return [{ engine, label, baseUrl: parsed.origin }];
      } catch {}
      return [];
    });
    return { items, skipped: sites.length - items.length };
  });
  const path = '/api/auth/dashboard/:space';
  function key(id: number, params: unknown) {
    const parsed = z.object({ space: z.string().regex(/^(own|[1-9]\d{0,9})$/) }).safeParse(params);
    if (!parsed.success) throw new ApiError(400, 'Invalid workspace');
    return 'dashboard.' + id + '.' + parsed.data.space;
  }
  app.get(path, async (req) => {
    if (!req.ctx) throw new ApiError(401, 'Login required');
    if (config.demo) return { local: true };
    const [row] = await db.query<{ value: unknown }>('select value from app_settings where key=$1', [
      key(req.ctx.operatorId, req.params),
    ]);
    return { layout: row?.value ?? null };
  });
  app.put(path, async (req) => {
    if (!req.ctx || config.demo) throw new ApiError(403, 'Read only');
    const data = dashboard.safeParse(req.body);
    if (!data.success) throw new ApiError(400, 'Invalid layout');
    await db.query(
      'insert into app_settings(key,value) values($1,$2::jsonb) on conflict(key) do update set value=excluded.value,updated_at=now()',
      [key(req.ctx.operatorId, req.params), JSON.stringify(data.data)],
    );
    return { ok: true };
  });
  let requests = 0,
    errors = 0,
    slow = 0;
  app.addHook('onResponse', async (req, res) => {
    if (req.url.startsWith('/api/')) {
      requests++;
      if (res.statusCode >= 500) errors++;
      if (res.elapsedTime >= 1000) slow++;
    }
  });
  app.get('/api/admin/diagnostics', async (req) => {
    if (!req.ctx) throw new ApiError(401, 'Login required');
    requireRoot(req.ctx);
    const start = performance.now();
    const [probe] = await db.query<{ ok: number }>('select 1 as ok');
    return {
      requests,
      errors,
      slow,
      uptime: Math.floor(process.uptime()),
      rss: Math.round(process.memoryUsage().rss / 1048576),
      database: db.kind,
      latency: Math.round(performance.now() - start),
      checks: {
        database: probe?.ok === 1,
        secret: !!config.secretKey,
        monitor: config.monitorIntervalMs > 0,
        backup: config.backupIntervalMs > 0 && !config.demo,
      },
      queries: db.insights?.(),
    };
  });
}
