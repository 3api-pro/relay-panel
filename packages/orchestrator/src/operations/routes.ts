import {readFile,lstat} from 'node:fs/promises'
import {join} from 'node:path'
import {walControl} from './wal.js'
import {SlidingWindowLimiter} from '../auth/ratelimit.js'
import {cloud,saveCloud,provider,destination} from './cloud.js'
import {objectStore,offsiteKey} from './offsite.js'
import {recover} from './recovery.js';
import { z } from 'zod';
import { latestSuccessfulBackup, listBackups, listBackupChecks, verifyBackup } from './backupCatalog.js';
import { inArray, and, desc, eq, isNull, like, lt, gt, ne, or, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { Db } from '../db/client.js';
import type { Config } from '../config.js';
import { appSettings, auditEvents, notifications, operators, paymentOrders, sites, schemaMigrations } from '../db/schema.js';
import { ApiError, requireRoot, requireWrite, tenantId } from '../auth/rbac.js';
import { inspectLocalEnvironment } from '../provision/environment.js';
import { toPgTimestamp } from '../auth/sessions.js';
import { accountMailReady } from '../auth/security.js';
import { BACKUP_STATE, performPanelBackup } from './backup.js';
import { writeAudit } from '../audit.js';
import { csvCell } from '../billing/aftercare.js';

import {drill,evidence} from './drill.js'
import {identity} from '../system/database-switch.js'
import {verifyPassword} from '../auth/passwords.js'
import type {PanelUpdater} from '../system/update-types.js'
export function registerOperationsRoutes(app: FastifyInstance, { db, config,updater }: { db: Db; config: Config;updater?:PanelUpdater|undefined }): void {
  const attempts=new SlidingWindowLimiter()
  app.get('/api/account/returning',async req=>{
    const ctx=req.ctx!
    if(config.demo||ctx.memberId||ctx.role!=='operator')return {returning:false}
    const [v]=await db.query<{returning:boolean}>(`with visits as (
      select distinct created_at::date d from audit_events where actor=$1 and ok
      and action in ('auth.login','auth.mfa.login') order by d desc limit 2
    ) select count(*)=2 and max(d)=current_date and max(d)-min(d)>=30 as returning from visits`,[ctx.email])
    return {returning:!!v?.returning}
  })
  app.get('/api/admin/operations/funnel',async req=>{
    const ctx=req.ctx!; requireRoot(ctx)
    if(ctx.memberId)throw new ApiError(403,'Denied')
    if(config.demo)return null
    const [row]=await db.query(`with cohort as (
      select id,email,created_at from operators where role='operator' and created_at>=current_date-89
    ), activity as (
      select o.id,min(a.created_at) filter(where a.action in ('auth.login','auth.mfa.login')) first_login,
      max(a.created_at) last_use from cohort o join audit_events a on a.actor=o.email and a.ok and a.created_at>=o.created_at
      group by o.id
    ), connection as (
      select operator_id,min(created_at) connected from sites group by operator_id
    ) select count(*)::int registered,count(first_login)::int signed,
      count(*) filter(where o.created_at<=now()-interval '7 days')::int eligible7,
      count(*) filter(where o.created_at<=now()-interval '7 days' and connected>=o.created_at and connected<o.created_at+interval '7 days')::int activated7,
      count(*) filter(where connected>=first_login)::int connected,
      count(*) filter(where connected>=first_login and last_use>=connected+interval '24 hours')::int reused,
      count(*) filter(where last_use<now()-interval '30 days' and connected>=first_login)::int dormant
      from cohort o left join activity a using(id) left join connection c on c.operator_id=o.id`)
    return row
  })
  let contributions: {expires:number; rows:Promise<unknown>}|undefined
  app.get('/api/admin/operations/contributions',async req=>{
    requireRoot(req.ctx!)
    if(req.ctx!.memberId || config.demo)throw new ApiError(403,'Denied')
    if(contributions && contributions.expires>Date.now())return contributions.rows
    const rows=(async()=>{
      const response=await fetch('https://api.github.com/repos/3api-pro/relay-panel/contributors?per_page=100',{
        redirect:'error',signal:AbortSignal.timeout(6000),headers:{'User-Agent':'relay-panel'}
      })
      if(!response.ok)throw Error('Unavailable')
      const people=z.array(z.object({type:z.string(), contributions:z.number().int().nonnegative()})).max(100)
        .parse(await response.json()).filter(p=>p.type==='User')
      return {people:people.length, commits:people.reduce((n,p)=>n+p.contributions,0),
        repeated:people.filter(p=>p.contributions>1).length,partial:!!response.headers.get('link')}
    })().catch(()=>{throw new ApiError(503,'GitHub unavailable')})
    contributions={expires:Date.now()+600000,rows}
    return rows
  })
  let lifecycle: {expires:number;rows:Promise<unknown>}|undefined
  app.get('/api/admin/operations/lifecycle',async req=>{
    const ctx=req.ctx!
    requireRoot(ctx)
    if(ctx.memberId)throw new ApiError(403,'Denied')
    if(config.demo)return null
    if(lifecycle && lifecycle.expires>Date.now())return lifecycle.rows
    const rows=db.query(`with visits as (
        select actor,count(distinct created_at::date) filter(where created_at>=current_date-30)::int days,
        bool_or(created_at<current_date-30) prior
        from audit_events where ok and action in ('auth.login','auth.mfa.login')
        and created_at>=current_date-60 and created_at<current_date group by actor
      ), connected as (
        select distinct operator_id from sites where status<>'destroyed'
      )
      select count(*)::int total, count(c.operator_id)::int activated,
        count(*) filter(where v.days>0)::int active,
        count(*) filter(where v.prior)::int previous,
        count(*) filter(where v.prior and v.days=0)::int lost,coalesce(sum(v.days),0)::int days,
        count(*) filter(where o.created_at<current_date-30 and coalesce(v.days,0)=0)::int inactive
      from operators o left join visits v on o.email=v.actor
      left join connected c on o.id=c.operator_id
      where o.role='operator' and o.status='active'`).then(result=>result[0])
    lifecycle={expires:Date.now()+60000,rows}
    try{return await rows}catch(e){lifecycle=undefined;throw e}
  })
  app.get('/api/admin/operations/retention',async req=>{
    requireRoot(req.ctx!)
    if(config.demo)return []
    return db.query(`with members as (
      select email,created_at::date joined from operators where role='operator' and created_at >= current_date - 90 and created_at < current_date
    ), visits as (
      select distinct actor,created_at::date visited from audit_events
      where created_at >= current_date - 90 and ok and action in ('auth.login','auth.mfa.login')
    ) select n, count(*)::int eligible,count(v.actor)::int returned
    from (values(1),(7),(30)) days(n) join members m on m.joined+n<current_date
    left join visits v on v.actor=m.email and v.visited=m.joined+n group by n order by n`)
  })
  app.get('/api/admin/operations/wal',async req=>{
    requireRoot(req.ctx!)
    return config.demo ? {configured:false}:walControl()
  })
  app.post('/api/admin/operations/wal',async req=>{
    const ctx=req.ctx!;requireRoot(ctx);requireWrite(ctx)
    if(config.demo||ctx.memberId) throw new ApiError(403,'Denied')
    const {action,password,job}=parse(z.object({action:z.enum(['pause','resume']),password:z.string().min(1).max(512),job:z.string().min(1)}).strict(),req.body)
    const actor=String(ctx.operatorId)
    if(attempts.tooMany(actor,60000,5)) throw new ApiError(429,'Please retry later')
    attempts.record(actor)
    const [op]=await db.orm.select().from(operators).where(eq(operators.id,ctx.operatorId))
    if(!op||op.role!=='root'||op.status!=='active'||job!==process.env.RP_WAL_JOB||!await verifyPassword(password,op.passwordHash)) throw new ApiError(403,'Denied')
    attempts.clear(actor)
    const result=await walControl(action)
    await writeAudit(db,{actor:ctx.email,action:'operations.wal.'+action,payload:{job},ok:!!result.ok})
    if(!result.ok)throw new ApiError(409,'Check replication link')
    return result
  })
  let ticket:{id:number,name:string,email:string,expires:number}|undefined
  app.get('/api/admin/operations/restores',async req=>{
    requireRoot(req.ctx!)
    if(config.demo||req.ctx!.memberId)return []
    const schema=z.object({slot:z.number().int(),state:z.enum(['ok','retry','failed']),attempt:z.number().int().min(1).max(3),consecutive:z.number().int().nonnegative(),checkedAt:z.string().datetime(),lastSuccess:z.union([z.string().datetime(),z.literal('')])})
    return Promise.all([0,1,2,3,4].map(async slot=>{
      const file=join(config.backupDirectory,'restore-'+slot+'.json')
      try{
        const info=await lstat(file)
        if(!info.isFile()||info.size>2048)throw Error()
        const row=schema.parse(JSON.parse(await readFile(file,'utf8')))
        const age=Date.now()-Date.parse(row.checkedAt)
        if(row.slot!==slot||age<0)throw Error()
        return {...row,state:age>36*3600000?'stale':row.state}
      }catch{return {slot,state:'unknown',attempt:0,consecutive:0,lastSuccess:''}}
    }))
  })
  app.get('/api/admin/operations/vault',async req=>{
    requireRoot(req.ctx!)
    if(config.demo||req.ctx!.memberId)return {configured:false}
    const path=join(config.backupDirectory,'vault-check.json')
    try{
      const info=await lstat(path)
      if(!info.isFile()||info.size>4096)return {configured:false}
      const v=z.object({backupId:z.number().int().positive(),tables:z.number().int().positive(),bytes:z.number().positive(),ms:z.number().nonnegative(),completedAt:z.string().datetime(),sourceAt:z.string().datetime(),excludedTables:z.array(z.string())}).parse(JSON.parse(await readFile(path,'utf8')))
      const age=Date.now()-Date.parse(v.sourceAt)
      return {configured:true,backupId:v.backupId,tables:v.tables,ms:v.ms,completedAt:v.completedAt,excluded:v.excludedTables.length,current:age>=0&&age<48*3600000&&Date.parse(v.completedAt)>=Date.parse(v.sourceAt)&&Date.parse(v.completedAt)<=Date.now()}
    }catch{return {configured:false}}
  })
  app.get('/api/admin/operations/disaster',async req=>{requireRoot(req.ctx!);return {...await evidence(db),database:await updater?.databaseStatus?.()}})
  app.post('/api/admin/operations/cloud',async req=>{
    const ctx=req.ctx!;requireRoot(ctx)
    if(config.demo)throw new ApiError(403,'Read only')
    const actor=String(ctx.operatorId)
    if(attempts.tooMany(actor,60000,5))throw new ApiError(429,'Please retry later')
    attempts.record(actor)
    const {target,password}=parse(z.object({target:destination,password:z.string().min(1).max(512)}).strict(),req.body)
    const [op]=await db.orm.select().from(operators).where(eq(operators.email,ctx.email))
    if(!op||!await verifyPassword(password,op.passwordHash))throw new ApiError(403,'Denied')
    attempts.clear(actor)
    try{offsiteKey()}catch{throw new ApiError(409,'RP_BACKUP_KEY required')}
    await saveCloud(db,target)
    await writeAudit(db,{actor:ctx.email,action:'operations.cloud',payload:{provider:target.provider},ok:true})
    return {ok:true}
  })
  app.post('/api/admin/operations/disaster',async req=>{requireRoot(req.ctx!);parse(z.object({confirmation:z.literal('DRILL')}),req.body);return drill(db,config,req.ctx!.email)})
  app.post('/api/admin/operations/switch',async req=>{
    const ctx=req.ctx!;requireRoot(ctx)
    const t=ticket
    if(!t||config.demo||!updater?.switchDatabase||ctx.email!==t.email||Date.now()>t.expires)throw new ApiError(409,'Unavailable')
    const {password}=parse(z.object({confirmation:z.literal('SWITCH '+t.id),name:z.literal(t.name),password:z.string().min(1).max(512)}),req.body)
    ticket=undefined
    const [op]=await db.orm.select().from(operators).where(eq(operators.email,ctx.email))
    if(!op?.passwordHash||!await verifyPassword(password,op.passwordHash))throw new ApiError(403,'Denied')
    await writeAudit(db,{actor:ctx.email,action:'operations.switch',payload:{id:t.id,name:t.name},ok:true})
    return {accepted:await updater.switchDatabase(t.name,ctx.email,identity(op.passwordHash,op.mfaSecret))}
  })
  app.get('/api/local/environment', async req => {
    requireWrite(req.ctx!);
    if (!config.localProvisionEnabled || config.deploymentMode !== 'self-hosted') return { enabled: false, ready: false, checks: [] };
    const result = await inspectLocalEnvironment(config.sitesRoot, config.dockerViaWsl);
    result.checks.push({ key: 'encryption', ok: !!config.secretKey, detail: 'Configure RP_SECRET_KEY to encrypt engine administrator credentials' });
    return { ...result, enabled: true, ready: result.checks.every(c => c.ok), portRange: config.portRange,
      ...(req.ctx!.role === 'root' ? { sitesRoot: config.sitesRoot } : {}) };
  });
  app.get('/api/onboarding', async req => {
    const ctx = req.ctx!;
    const [account] = await db.orm.select({emailVerifiedAt:operators.emailVerifiedAt,mfa:sql<boolean>`${operators.mfaSecret} is not null`}).from(operators).where(eq(operators.id, ctx.operatorId));
    const [owned] = await db.orm.select({ total: sql<number>`count(*)::int`, readonly: sql<number>`count(*) filter(where ${sites.readonly})::int` }).from(sites)
      .where(and(eq(sites.operatorId, tenantId(ctx)), ne(sites.status, 'destroyed'),ctx.scope?inArray(sites.id,ctx.scope.sites):undefined));
    return { mode: config.deploymentMode, emailVerified: !!account?.emailVerifiedAt, mfaEnabled: !!account?.mfa,
      connectedSites: owned?.total ?? 0, readonlySites: owned?.readonly ?? 0, hardwareProvided: false };
  });
  app.get('/api/admin/operations', async req => {
    requireRoot(req.ctx!);
    const [backup] = await db.orm.select().from(appSettings).where(eq(appSettings.key, BACKUP_STATE));
    const [pending] = await db.orm.select({ count: sql<number>`count(*)::int` }).from(paymentOrders)
      .where(and(eq(paymentOrders.status, 'paid'), lt(paymentOrders.paidAt, toPgTimestamp(new Date(Date.now() - 300_000)))));
    const [failedMail] = await db.orm.select({ count: sql<number>`count(*)::int` }).from(notifications).where(eq(notifications.status, 'failed'));
    const [missingMfa] = await db.orm.select({ count: sql<number>`count(*)::int` }).from(operators)
      .where(and(eq(operators.role, 'root'), eq(operators.status, 'active'), isNull(operators.mfaSecret)));
    const latestSuccess = await latestSuccessfulBackup(db);
    const ageMs = latestSuccess?.ageMs ?? Date.now() - Date.parse(String(backup?.value.status === 'success' ? backup.value.completedAt ?? '' : ''));
    return { deploymentMode: config.deploymentMode, provisioningDisabled: !config.localProvisionEnabled,
      accountEmailReady: accountMailReady(config), emailVerificationRequired: config.emailVerificationRequired,
      adminMfaRequired: config.adminMfaRequired, adminsWithoutMfa: missingMfa?.count ?? 0,
      backup: backup?.value ?? null, latestSuccessfulBackup: latestSuccess?.backup ?? null, automaticBackupEnabled: config.backupIntervalMs > 0,
      backupExcludedTables: config.backupExcludeTables,
      backupOverdue: !Number.isFinite(ageMs) || ageMs > Math.max(86_400_000, config.backupIntervalMs * 1.5),
      paidUnfulfilled: pending?.count ?? 0, failedNotifications: failedMail?.count ?? 0,
      migrations: (await db.orm.select({ name: schemaMigrations.name }).from(schemaMigrations)).map(x => x.name),
    };
  });
  app.post('/api/admin/operations/backup', async req => { requireRoot(req.ctx!); return performPanelBackup(db, config, req.ctx!.email); });
  const backupId = z.coerce.number().int().positive().max(2147483647);
  const pageQuery = z.object({ beforeId: backupId.optional(), limit: z.coerce.number().int().min(1).max(100).default(20) });
  function parse<T extends z.ZodTypeAny>(schema: T, value: unknown): z.output<T> {
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new ApiError(400, '备份参数无效');
    return parsed.data;
  }
  app.get('/api/admin/operations/backups', async req => {
    requireRoot(req.ctx!);
    return listBackups(db, parse(pageQuery.extend({ status: z.enum(['running','succeeded','failed','interrupted']).optional() }).strict(), req.query));
  });
  app.get<{ Params: { id: string } }>('/api/admin/operations/backups/:id/checks', async req => {
    requireRoot(req.ctx!);
    return listBackupChecks(db, parse(backupId, req.params.id), parse(pageQuery.strict(), req.query));
  });
  app.post<{ Params: { id: string } }>('/api/admin/operations/backups/:id/verify', async req => {
    requireRoot(req.ctx!);
    parse(z.object({}).strict(), req.body ?? {});
    return verifyBackup(db, config, parse(backupId, req.params.id), req.ctx!.email);
  });
  app.post<{Params:{id:string}}>('/api/admin/operations/backups/:id/restore',async req=>{
    requireRoot(req.ctx!)
    const id=parse(backupId,req.params.id)
    const {source}=parse(z.object({confirmation:z.literal('RESTORE '+id),source:provider.optional()}).strict(),req.body)
    const store=source?await objectStore(source,(await cloud(db)).env).catch(()=>{throw new ApiError(409,'Cloud unavailable')}):undefined
    const result=await recover(db,config,id,req.ctx!.email,false,store)
    ticket={name:result.name,email:req.ctx!.email,id,expires:Date.now()+600000}
    return {...result,managed:!!updater?.switchDatabase&&!config.backupExcludeTables.length}
  })
  app.get<{ Querystring: { afterId?: string } }>('/api/audit/export.csv', async (req, reply) => {
    const ctx = req.ctx!;
    if (ctx.role === 'viewer') throw new ApiError(403, '平台观察员不能导出审计');
    const afterId = req.query.afterId === undefined ? 0 : Number(req.query.afterId);
    if (!Number.isSafeInteger(afterId) || afterId < 0) throw new ApiError(400, '审计游标无效');
    const rows = await db.orm.select({ id: auditEvents.id, at: auditEvents.createdAt, actor: auditEvents.actor, action: auditEvents.action,
      site: sites.label, ok: auditEvents.ok }).from(auditEvents).leftJoin(sites, eq(sites.id, auditEvents.siteId))
      .where(and(gt(auditEvents.id, afterId), ctx.role === 'root' ? undefined : or(eq(sites.operatorId, tenantId(ctx)),
        and(eq(auditEvents.actor, ctx.email), isNull(auditEvents.siteId), or(like(auditEvents.action, 'auth.%'), like(auditEvents.action, 'support.%'), like(auditEvents.action, 'team.%'))))))
      .orderBy(auditEvents.id).limit(10_000);
    reply.header('X-Next-After-Id', String(rows.at(-1)?.id ?? afterId));
    await writeAudit(db, { actor: ctx.email, action: 'audit.export', payload: { rows: rows.length, ownerId: tenantId(ctx) }, ok: true });
    return reply.type('text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="audit.csv"')
      .send('\ufeff' + [['ID', 'UTC time', 'Actor', 'Action', 'Site', 'Success'], ...rows.map(r => [r.id, r.at, r.actor, r.action, r.site, r.ok])]
        .map(r => r.map(csvCell).join(',')).join('\r\n'));
  });
}
