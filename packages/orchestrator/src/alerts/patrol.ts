import { locked, readState, saveState } from '../db/state.js';
import type { Db } from '../db/client.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ApiError, requireRoot } from '../auth/rbac.js';
import type { SitesService, SitesServiceDeps } from '../sites/service.js';
import { writeAudit } from '../audit.js';

export type Outcome = 'healthy' | 'down' | 'unverified' | 'channelError' | 'attention' | 'failed' | 'pending';
export type Mode = 'health' | 'channels' | 'verify';
type Row = { slug: string; outcome: Outcome };
interface Run {
  id: number; mode: Mode; source: 'timer' | 'manual' | 'demo';
  started: string; finished: string | null; rows: Row[];
}

export class Patrol {
  private sequence = 0;
  history: Run[] = [];
  current: Run | null = null;
  next: number | null = null;
  interval = 0;
  skipped = 0;

  constructor(private db?: Db) {}

  private async change<T>(fn: (state: { current: Run | null; history: Run[]; lease: number; sequence: number }) => T) {
    const key = 'ops.patrol.v1';
    return locked(this.db!, key, async tx => {
      const state = await readState<{ current: Run | null; history: Run[]; lease: number; sequence: number }>(
        tx, key, { current: null, history: [], lease: 0, sequence: 0 });
      const before = JSON.stringify(state);
      if (state.current && state.lease <= Date.now()) {
        this.finish(state.current);
        state.history = [state.current, ...state.history].slice(0, 20);
        state.current = null;
      }
      const result = fn(state);
      if (JSON.stringify(state) !== before) await saveState(tx, key, state);
      return result;
    });
  }

  snapshot() { return this.change(({ current, history }) => ({ current, history })); }

  async claim(mode: Mode, source: Run['source'], slugs: string[]) {
    return this.change(state => {
      if (state.current) return null;
      const run = this.begin(mode, source, slugs);
      run.id = ++state.sequence;
      state.current = run;
      state.lease = Date.now() + 300_000;
      return run;
    }).catch(err => { this.current = null; throw err; });
  }

  async checkpoint(run: Run) {
    if (!this.db) return true;
    return this.change(state => {
      if (state.current?.id !== run.id) return false;
      state.current = run;
      state.lease = Date.now() + 300_000;
      return true;
    });
  }

  async complete(run: Run) {
    this.finish(run);
    if (this.db) await this.change(state => {
      if (state.current?.id !== run.id) return;
      state.history = [run, ...state.history].slice(0, 20);
      state.current = null;
    });
  }

  begin(mode: Mode, source: Run['source'], slugs: string[]): Run {
    if (this.current) throw new ApiError(409, '巡检正在执行');
    const run: Run = { id: ++this.sequence, mode, source, started: new Date().toISOString(), finished: null,
      rows: slugs.map(slug => ({ slug, outcome: 'pending' })) };
    this.current = run;
    return run;
  }

  finish(run: Run) {
    for (const row of run.rows) if (row.outcome === 'pending') row.outcome = 'failed';
    run.finished = new Date().toISOString();
    this.history.unshift(run);
    this.history.length = Math.min(this.history.length, 20);
    this.current = null;
  }

  async execute(run: Run, check: (slug: string) => Promise<Outcome>) {
    let cursor = 0;
    const worker = async () => {
      while (cursor < run.rows.length) {
        const row = run.rows[cursor++]!;
        try { row.outcome = await check(row.slug); }
        catch { row.outcome = 'failed'; }
        if (!await this.checkpoint(run)) return;
      }
    };
    try { await Promise.all([worker(), worker(), worker()]); }
    finally { await this.complete(run); }
  }
}

const monitors = new WeakMap<object, Patrol>();
export function patrolFor(key: Db) {
  let store = monitors.get(key);
  if (!store) { store = new Patrol(key); monitors.set(key, store); }
  return store;
}

const input = z.object({
  mode: z.enum(['health', 'channels', 'verify']),
  slugs: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]{1,31}$/)).min(1).max(50),
}).strict();
function root(req: FastifyRequest) {
  if (!req.ctx) throw new ApiError(401, '未登录');
  requireRoot(req.ctx);
  return req.ctx;
}

export function registerPatrol(app: FastifyInstance, deps: SitesServiceDeps, service: SitesService) {
  const store = patrolFor(deps.db);
  app.get('/api/ops/patrol', async (req, reply) => {
    root(req);
    reply.header('Cache-Control', 'no-store');
    return { demo: deps.config.demo, interval: store.interval, next: store.next, skipped: store.skipped,
      ...await store.snapshot() };
  });

  app.post('/api/ops/patrol', async (req, reply) => {
    const ctx = root(req);
    if (deps.config.demo) throw new ApiError(403, '只读演示');
    const parsed = input.safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, '请选择 1 至 50 个站点和有效巡检类型');
    const { mode, slugs } = parsed.data;
    const run = await store.claim(mode, 'manual', [...new Set(slugs)]);
    if (!run) throw new ApiError(409, '巡检正在执行');
    try {
      await writeAudit(deps.db, { actor: ctx.email, action: 'patrol.start', siteId: null,
        payload: { mode, slugs: run.rows.map(r => r.slug), id: run.id }, ok: true });
    } catch (error) { await store.complete(run); throw error; }
    void store.execute(run, slug => service.inspectSite(ctx, slug, mode)).catch(() => req.log.error('Patrol persistence failed'));
    return reply.code(202).send({ id: run.id });
  });

  // Demo adapters are in-memory. No shared history, writes or notifications.
  if (deps.config.demo) app.get('/api/ops/preview', async (req, reply) => {
    const ctx = root(req);
    const query = req.query as Record<string, unknown>;
    const parsed = input.safeParse({ mode: query.mode, slugs: typeof query.slugs === 'string' ? query.slugs.split(',') : [] });
    if (!parsed.success) throw new ApiError(400, 'Invalid preview');
    const temp = new Patrol();
    const run = temp.begin(parsed.data.mode, 'demo', [...new Set(parsed.data.slugs)]);
    await temp.execute(run, slug => service.inspectSite(ctx, slug, run.mode));
    return reply.header('Cache-Control', 'no-store').send(run);
  });
}
