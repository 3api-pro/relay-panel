import { createHash, randomUUID } from 'node:crypto';
import { and, desc, eq, lt, ne, sql } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ApiError, tenantId } from '../auth/rbac.js';
import { writeAudit } from '../audit.js';
import { withBillingTransaction } from '../billing/transaction.js';
import type { Db } from '../db/client.js';
import { auditEvents, organizationMembers, sites } from '../db/schema.js';
import { readState, saveState } from '../db/state.js';

export const policy = z.object({
  sites: z.array(z.number().int().positive()).max(500),
  features: z.array(z.enum(['channels','users','domains','branding','usage','audit','lifecycle','settings'])).max(8),
}).strict();
export type Scope = z.infer<typeof policy>;
export const scopeKey = (id: number) => 'team.scope.' + id;
const queueKey = (owner: number) => 'team.approvals.' + owner;
type Ticket = {
  id: string; actor: string; member: number; target: string; digest: string;
  expires: number; status: 'pending' | 'approved' | 'rejected' | 'used';
};
async function queue(tx: Db, owner: number) {
  const { items } = await readState<{ items: Ticket[] }>(tx, queueKey(owner), { items: [] });
  return items.filter(t => t.expires > Date.now());
}
async function owned(db: Db, owner: number) {
  return db.orm.select({ id: sites.id, slug: sites.slug }).from(sites)
    .where(and(eq(sites.operatorId, owner), ne(sites.status, 'destroyed')));
}
function route(req: FastifyRequest) { return req.routeOptions.url ?? ''; }
const safe = (req: FastifyRequest) => ['GET','HEAD'].includes(req.method);
const traces = new WeakMap<FastifyRequest, string>();

export function registerGovernance(app: FastifyInstance, db: Db, demo: boolean) {
  app.addHook('preHandler', async (req, reply) => {
    const ctx = req.ctx;
    if (!ctx?.teamRole) return;
    const path = route(req);
    const { slug } = req.params as { slug?: string };
    const part = path.split('/')[4];
    const feature = part === 'groups' ? 'channels' : !part && req.method === 'PATCH' ? 'settings'
      : !part || ['upgrade','start','stop','remove','retry-install'].includes(part) ? 'lifecycle' : part;
    if (ctx.scope) {
      if (path === '/api/sites' && safe(req)) return;
      if (!path.startsWith('/api/sites/:slug') || !slug ||
          ((part || !safe(req)) && !ctx.scope.features.some(f => f === feature))) {
        throw new ApiError(403, '当前成员未获此功能授权');
      }
    }
    if (safe(req) || (path === '/api/sites/batch' && (req.body as {dryRun?:unknown})?.dryRun === true)) return;
    const risk = ctx.scope || req.method === 'DELETE' && !part || path === '/api/sites/batch' ||
      ['stop','remove','upgrade','retry-install','channels','users','domains'].includes(part ?? '');
    if (!risk) return;
    const owner = tenantId(ctx);
    const batch = path === '/api/sites/batch';
    const body = req.body as Record<string, unknown> | undefined;
    const slugs = batch ? z.array(z.string()).min(1).max(50).parse(body?.slugs) : slug ? [slug] : [];
    if (!slugs.length) throw new ApiError(403, '请由工作区所有者操作');
    const params = req.params as Record<string,string>;
    const changes = Object.keys(body ?? {}).filter(key => /^[a-zA-Z][a-zA-Z0-9_]{0,30}$/.test(key)).sort().join(', ');
    const target = [req.method, path, ...slugs, params.id, params.domain, batch ? String(body?.kind) : '', changes, typeof body?.enabled === 'boolean' ? 'enabled='+body.enabled : ''].filter(Boolean).join(' ');
    if (target.length > 2048) throw new ApiError(400, '操作目标过长');
    const result = await withBillingTransaction(db, owner, async tx => {
      const available = await owned(tx, owner);
      const ids = slugs.map(s => available.find(row => row.slug === s)?.id);
      if (ids.some(id => !id || (ctx.scope && !ctx.scope.sites.includes(id)))) throw new ApiError(404, '站点不存在');
      const items = await queue(tx, owner);
      const digest = createHash('sha256').update(JSON.stringify([ctx.operatorId, ctx.memberId, owner, ids, target, req.url, params, req.body, ctx.scope])).digest('hex');
      let item = items.find(t => t.digest === digest && ['pending','approved'].includes(t.status));
      const confirm = req.headers['x-team-confirm'];
      if (!item && confirm === 'request') {
        if (items.length >= 200) throw new ApiError(429, '审批队列已满');
        item = { id: randomUUID(), actor: ctx.email, member: ctx.memberId!, digest, target, expires: Date.now()+3600000, status: 'pending' };
        items.unshift(item);
      } else if (item?.status === 'approved' && confirm === item.id) {
        item.status = 'used';
      } else return { step: item?.status ?? 'request', id: item?.id, target };
      await saveState(tx, queueKey(owner), { items });
      await writeAudit(tx, { actor: ctx.email, action: 'approval.' + item.status, payload: { owner, target, ticket: item.id }, ok: true });
      if (item.status === 'used') { traces.set(req,item.id); return null; }
      return { step: item.status, id: item.id, target };
    });
    if (result) return reply.code(428).send({ ...result, error: '需工作区所有者审批并再次确认' });
  });

  app.addHook('onSend', async (req, reply, payload) => {
    const ctx = req.ctx;
    if (route(req) === '/api/sites/batch' && (req.body as {dryRun?:unknown})?.dryRun === true) return payload;
    if (demo || !ctx || !route(req).startsWith('/api/') || (safe(req) && !ctx.teamRole)) return payload;
    const { slug, id } = req.params as Record<string,string>;
    const role = route(req) === '/api/team/members/:id' ? (req.body as {role?:string})?.role : undefined;
    await writeAudit(db, { actor: ctx.email, action: 'workspace.request', ok: reply.statusCode < 400,
      payload: { owner: tenantId(ctx), method: req.method, role, route: route(req), slug, id, status: reply.statusCode, ticket: traces.get(req) } });
    return payload;
  });

  app.get('/api/team/governance', async (req, reply) => {
    const owner = req.ctx!.operatorId;
    const before = Number((req.query as { before?: string }).before);
    const history = await db.orm.select().from(auditEvents)
      .where(and(sql`${auditEvents.payload}->>'owner' = ${String(owner)}`,
        sql`(${auditEvents.action} IN ('workspace.request','team.scope') OR ${auditEvents.action} LIKE 'approval.%')`,
        Number.isSafeInteger(before) && before > 0 ? lt(auditEvents.id,before) : undefined))
      .orderBy(desc(auditEvents.id)).limit(50);
    const tickets = (await queue(db, owner)).map(({ digest, ...rest }) => rest);
    return reply.header('Cache-Control','no-store').send({ sites: await owned(db, owner), tickets, history });
  });

  app.put<{ Params: { id: string } }>('/api/team/members/:id/scope', async req => {
    const ctx = req.ctx!, owner = ctx.operatorId, id = Number(req.params.id);
    const data = policy.safeParse(req.body);
    if (!data.success || !Number.isSafeInteger(id)) throw new ApiError(400,'权限配置无效');
    if (ctx.role === 'viewer') throw new ApiError(403,'只读');
    return withBillingTransaction(db,owner,async tx => {
      const [member] = await tx.orm.select().from(organizationMembers).where(and(eq(organizationMembers.id,id),eq(organizationMembers.ownerId,owner)));
      if (!member) throw new ApiError(404,'成员不存在');
      const rows = await owned(tx,owner);
      if (data.data.sites.some(site => !rows.some(row => row.id === site))) throw new ApiError(403,'站点不可用');
      const before = await readState(tx,scopeKey(id),null);
      await saveState(tx,scopeKey(id),data.data);
      await writeAudit(tx,{actor:ctx.email,action:'team.scope',payload:{owner,id,before,after:data.data},ok:true});
      return { ok:true };
    });
  });

  app.post<{ Params: { id: string } }>('/api/team/approvals/:id', async req => {
    const ctx = req.ctx!, owner = ctx.operatorId;
    const data = z.object({ approve:z.boolean() }).safeParse(req.body);
    if (!data.success || ctx.role === 'viewer') throw new ApiError(403,'审批无效');
    return withBillingTransaction(db,owner,async tx => {
      const items = await queue(tx,owner);
      const item = items.find(t => t.id === req.params.id && t.status === 'pending');
      if (!item || item.actor === ctx.email) throw new ApiError(409,'申请不可审批');
      item.status = data.data.approve ? 'approved' : 'rejected';
      await saveState(tx,queueKey(owner),{items});
      await writeAudit(tx,{actor:ctx.email,action:'approval.'+item.status,payload:{owner,target:item.target,ticket:item.id},ok:true});
      return {ok:true};
    });
  });
}
