import { SlidingWindowLimiter } from '../auth/ratelimit.js';
import { validateArchive, reconcileBills } from './linkedArchive.js';
import { encryptSecret, decryptSecret } from '../secrets.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { eq, like, desc, and, sql } from 'drizzle-orm';
import type { SiteCustomerRecord as Customer } from '@relay-panel/adapter-core';
import { appSettings, operators } from '../db/schema.js';
import { ApiError, requireRoot } from '../auth/rbac.js';
import { verifyPassword } from '../auth/passwords.js';
import { randomPassword } from '../secrets.js';
import { writeAudit } from '../audit.js';
import type { SitesService, SitesServiceDeps } from './service.js';
const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const slug = z.string().regex(/^[a-z0-9][a-z0-9-]{1,31}$/);
const pair = z.object({ source: slug, target: slug });
const login = (u: Customer) => u.username?.trim() || 'user' + u.userId;
export function classify(source: Customer[], target: Customer[], engine: string) {
  const names = new Set<string>(),
    emails = new Set<string>();
  const add = (u: Customer) => {
    if (u.username) names.add(u.username.trim().toLowerCase());
    if (u.email) emails.add(u.email.trim().toLowerCase());
  };
  target.forEach(add);
  return source.map((u) => {
    const username = login(u),
      email = u.email?.trim().toLowerCase() ?? '';
    const status =
      u.role !== 'user' || u.status !== 'active' || u.hasSubscription || u.frozenBalance
        ? 'restricted'
        : !Number.isSafeInteger(u.userId) ||
            u.userId <= 0 ||
            !z.string().email().safeParse(email).success ||
            !/^[a-zA-Z0-9_.-]{1,20}$/.test(username)
          ? 'invalid'
          : names.has(username.toLowerCase()) || emails.has(email)
            ? 'conflict'
            : u.balance === undefined ||
                !Number.isFinite(u.balance) ||
                u.balance < 0 ||
                (engine === 'newapi' && u.balance !== 0)
              ? 'balance-review'
              : 'ready';
    add({ ...u, username, email });
    return { id: u.userId, username, email, status, balance: u.balance };
  });
}
export function registerMigration(app: FastifyInstance, { db, config }: SitesServiceDeps, service: SitesService) {
  const active = new Set<number>();
  const attempts = new SlidingWindowLimiter();
  const base = '/api/admin/migration';
  const historyKey = (id: number) => 'migration-log:' + id + ':';
  const reauth = async (ctx: import('../auth/rbac.js').SessionCtx, password: string) => {
    requireRoot(ctx);
    if (config.demo || ctx.memberId) throw new ApiError(403, 'Denied');
    const actor = String(ctx.operatorId);
    if (attempts.tooMany(actor, 60000, 5)) throw new ApiError(429, 'Please retry later');
    attempts.record(actor);
    const [op] = await db.orm.select().from(operators).where(eq(operators.id, ctx.operatorId));
    if (!op || op.status !== 'active' || op.role !== 'root' || !(await verifyPassword(password, op.passwordHash)))
      throw new ApiError(403, 'Denied');
    attempts.clear(actor);
  };
  const routeHash = (r: import('@relay-panel/adapter-core').ChannelRecord) =>
    digest([
      r.id,
      r.name,
      r.baseUrl,
      r.protocol,
      [...r.models].sort(),
      [...(r.groups ?? [])].sort(),
      r.priority,
      r.weight,
      r.modelMapping,
    ]);
  const customerHash = (u: { id: string; email?: string; username?: string; balance?: number; role: string }) =>
    digest([u.id, u.username, u.email, u.balance, u.role]);
  const bind = (s: { id: number; engine: string; baseUrl: string }) => digest([s.id, s.engine, s.baseUrl]);
  app.get(base + '/history', async (req) => {
    const ctx = req.ctx!;
    requireRoot(ctx);
    if (ctx.memberId) throw new ApiError(403, 'Denied');
    const query = pair.safeParse(req.query);
    if (!query.success) throw new ApiError(400, 'Invalid pair');
    const { source, target } = query.data;
    const a = { site: await service.migrationIdentity(ctx, source) },
      b = { site: await service.migrationIdentity(ctx, target) };
    const logs = await db.orm
      .select()
      .from(appSettings)
      .where(like(appSettings.key, historyKey(b.site.id) + a.site.id + ':%'))
      .orderBy(desc(appSettings.updatedAt))
      .limit(100);
    return {
      entries: logs.map(({ key, value: v, updatedAt }) => ({
        receipt: key.split(':').pop(),
        kind: v.kind,
        sourceId: v.sourceId,
        targetId: v.targetId,
        state: v.state,
        repairable: v.kind === 'channel' && !!v.fixedHash && Array.isArray(v.models),
        updatedAt,
      })),
    };
  });
  app.post(base + '/plan', async (req) => {
    const ctx = req.ctx!;
    const parsed = pair
      .extend({
        sourceId: z.number().int().positive().safe(),
        group: z.number().int().positive().safe(),
        password: z.string().min(1).max(512),
        confirmation: z.string(),
      })
      .strict()
      .safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, 'Invalid plan');
    const { source, target, sourceId, group, password, confirmation } = parsed.data;
    await reauth(ctx, password);
    if (confirmation !== 'DRAFT ' + target) throw new ApiError(403, 'Denied');
    const a = await service.migrationClient(ctx, source),
      b = await service.migrationClient(ctx, target, true);
    const from = a.client.planMigration,
      to = b.client.planMigration;
    if (
      a.site.engine !== 'newapi' ||
      b.site.engine !== 'sub2api' ||
      !from ||
      !to?.draft ||
      a.site.baseUrl === b.site.baseUrl ||
      active.has(b.site.id)
    )
      throw new ApiError(409, 'Unsupported target');
    active.add(b.site.id);
    try {
      const item = (await from.list()).find((r) => r.id === sourceId);
      if (
        !item ||
        !item.name?.trim() ||
        item.name.length > 100 ||
        item.currency !== 'USD' ||
        !Number.isFinite(item.price) ||
        item.price <= 0 ||
        item.price > 9999 ||
        Number(item.price.toFixed(2)) !== item.price ||
        !Number.isSafeInteger(item.days) ||
        item.days <= 0 ||
        item.days > 3650
      )
        throw new ApiError(409, 'Review price and duration');
      if (!(await b.client.groups.list()).some((g) => g.id === String(group)))
        throw new ApiError(409, 'Missing group');
      const spec = { name: item.name.trim(), days: item.days, price: item.price, currency: item.currency, group };
      const receipt = digest([bind(a.site), bind(b.site), 'plan', sourceId]);
      const key = historyKey(b.site.id) + a.site.id + ':' + receipt;
      if ((await to.list()).some((p) => p.name.trim().toLowerCase() === spec.name.toLowerCase()))
        throw new ApiError(409, 'Plan conflict');
      const value = {
        kind: 'plan',
        sourceId,
        binding: bind(b.site),
        sourceBinding: bind(a.site),
        state: 'pending',
        spec,
      };
      const claim = await db.orm
        .insert(appSettings)
        .values({ key, value })
        .onConflictDoNothing()
        .returning({ key: appSettings.key });
      if (!claim.length) throw new ApiError(409, 'Already submitted');
      let verified = false;
      try {
        const id = await to.draft(spec);
        const found = (await to.list()).find((r) => r.id === id);
        verified =
          Number.isSafeInteger(id) &&
          id > 0 &&
          !!found &&
          found.selling === false &&
          found.group === group &&
          found.name === spec.name &&
          found.days === spec.days &&
          found.price === spec.price &&
          found.currency === spec.currency;
        await db.orm
          .update(appSettings)
          .set({ value: { ...value, targetId: id, state: verified ? 'verified' : 'review' } })
          .where(eq(appSettings.key, key));
        return { receipt, verified, targetId: id };
      } finally {
        await writeAudit(db, {
          actor: ctx.email,
          siteId: b.site.id,
          action: 'migration.plan',
          ok: verified,
          payload: { receipt },
        });
      }
    } finally {
      active.delete(b.site.id);
    }
  });
  const groupSchema = pair
    .extend({
      name: z
        .string()
        .regex(/^[A-Za-z0-9_.-]{1,64}$/)
        .refine((n) => !(n in Object.prototype)),
      ratio: z.number().positive().max(10000),
      password: z.string().min(1).max(512),
      confirmation: z.string(),
    })
    .strict();
  const listGroups = (g: import('@relay-panel/adapter-core').EngineAdminClient['groups']) =>
    g.migrationList ? g.migrationList() : g.list();
  app.post(base + '/group', async (req) => {
    const parsed = groupSchema.safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, 'Invalid group');
    const { source, target, name, ratio, password, confirmation } = parsed.data,
      ctx = req.ctx!;
    await reauth(ctx, password);
    if (confirmation !== 'IMPORT ' + target) throw new ApiError(403, 'Denied');
    const a = await service.migrationClient(ctx, source),
      b = await service.migrationClient(ctx, target, true);
    if (a.site.engine === b.site.engine || a.site.baseUrl === b.site.baseUrl || active.has(b.site.id))
      throw new ApiError(409, 'Invalid target');
    active.add(b.site.id);
    try {
      const same = (item: { name: string }) => item.name.toLowerCase() === name.toLowerCase();
      const current = (await listGroups(a.client.groups)).filter(same);
      const group = current[0];
      if (current.length !== 1 || !group || group.name !== name || group.ratio !== ratio)
        throw new ApiError(409, 'Source mismatch');
      const receipt = digest([bind(a.site), bind(b.site), 'group', group.id]);
      const key = historyKey(b.site.id) + a.site.id + ':' + receipt;
      const existing = (await listGroups(b.client.groups)).filter(same);
      const [log] = await db.orm.select().from(appSettings).where(eq(appSettings.key, key));
      if (existing.length || log) {
        if (
          log?.value.state === 'verified' &&
          existing.length === 1 &&
          existing[0]?.id === log.value.targetId &&
          existing[0]?.name === name &&
          existing[0]?.ratio === ratio
        )
          return { receipt, verified: true, changed: false };
        throw new ApiError(409, 'Group conflict');
      }
      const value = {
        kind: 'group',
        sourceId: group.id,
        sourceBinding: bind(a.site),
        binding: bind(b.site),
        state: 'pending',
        name,
        ratio,
      };
      const claim = await db.orm
        .insert(appSettings)
        .values({ key, value })
        .onConflictDoNothing()
        .returning({ key: appSettings.key });
      if (!claim.length) throw new ApiError(409, 'Busy');
      let verified = false;
      try {
        const created = await b.client.groups.create({ name, ratio });
        const rows = (await listGroups(b.client.groups)).filter(same);
        verified =
          rows.length === 1 && rows[0]?.name === name && rows[0].id === created.id && rows[0].ratio === ratio;
        await db.orm
          .update(appSettings)
          .set({ value: { ...value, state: verified ? 'verified' : 'review', targetId: created.id } })
          .where(eq(appSettings.key, key));
        return { receipt, verified, changed: true };
      } finally {
        await writeAudit(db, {
          actor: ctx.email,
          siteId: b.site.id,
          action: 'migration.group',
          payload: { receipt },
          ok: verified,
        });
      }
    } finally {
      active.delete(b.site.id);
    }
  });
  app.post(base + '/channel', async (req) => {
    const parsed = pair
      .extend({
        sourceId: z.string().min(1).max(80),
        baseUrl: z.string().url().startsWith('https://'),
        name: z.string().min(1).max(64),
        models: z.array(z.string().min(1).max(180)).min(1).max(250),
        apiKey: z.string().min(1).max(4096),
        password: z.string().min(1).max(512),
        confirmation: z.string(),
      })
      .strict()
      .safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, 'Invalid channel');
    const ctx = req.ctx!,
      { source, target, password, sourceId, name, baseUrl, models, apiKey, confirmation } = parsed.data;
    await reauth(ctx, password);
    if (confirmation !== 'IMPORT ' + target) throw new ApiError(403, 'Denied');
    const a = await service.migrationClient(ctx, source),
      b = await service.migrationClient(ctx, target, true);
    if (a.site.engine === b.site.engine || active.has(b.site.id)) throw new ApiError(409, 'Invalid target');
    active.add(b.site.id);
    try {
      const current = (await service.listChannels(ctx, source)).find((r) => r.id === sourceId);
      if (
        !current ||
        current.name !== name ||
        current.baseUrl !== baseUrl ||
        !current.enabled ||
        (await service.listChannels(ctx, target)).some((r) => r.name === name)
      )
        throw new ApiError(409, 'Refresh preview');
      const receipt = digest([bind(a.site), bind(b.site), 'channel', sourceId]);
      const key = historyKey(b.site.id) + a.site.id + ':' + receipt;
      const value = {
        kind: 'channel',
        identity: name.trim().toLowerCase(),
        sourceBinding: bind(a.site),
        sourceId,
        binding: bind(b.site),
        state: 'pending',
      };
      const claim = await db.orm
        .insert(appSettings)
        .values({ key, value })
        .onConflictDoNothing()
        .returning({ key: appSettings.key });
      if (!claim.length) throw new ApiError(409, 'Already submitted');
      const written = await service.createChannel(ctx, target, {
        name,
        baseUrl,
        models,
        apiKey,
        protocol: current.protocol,
        ...(b.site.engine === 'sub2api'
          ? { priority: 0, modelMapping: Object.fromEntries(models.map((m) => [m, m])) }
          : {}),
      });
      const read = async () => (await service.listChannels(ctx, target)).find((x) => x.id === written.id);
      const same = (item: typeof written) =>
        item.enabled && item.name === name && item.baseUrl === baseUrl && item.protocol === current.protocol;
      const matches = (item: typeof written) =>
        b.site.engine === 'newapi'
          ? digest([...item.models].sort()) === digest([...models].sort())
          : item.priority === 0;
      let fresh = await read();
      if (fresh && same(fresh) && !matches(fresh)) {
        const again = await read();
        if (again && same(again) && routeHash(again) === routeHash(fresh)) {
          await service.updateChannel(
            ctx,
            target,
            written.id,
            b.site.engine === 'newapi' ? { models } : { priority: 0 },
          );
          fresh = await read();
        }
      }
      const ok = fresh && same(fresh) && matches(fresh);
      await db.orm
        .update(appSettings)
        .set({
          value: {
            ...value,
            state: ok ? 'verified' : 'review',
            targetId: written.id,
            models,
            priority: fresh?.priority,
            fixedHash: fresh
              ? b.site.engine === 'sub2api'
                ? Number.isSafeInteger(fresh.priority)
                  ? routeHash({ ...fresh, priority: 0 })
                  : null
                : routeHash({ ...fresh, models: [] })
              : null,
            hash: fresh ? routeHash(fresh) : null,
          },
        })
        .where(eq(appSettings.key, key));
      return {
        receipt,
        targetId: written.id,
        verified: !!ok,
      };
    } finally {
      active.delete(b.site.id);
    }
  });
  app.post(base + '/archive', { bodyLimit: 8 * 1024 * 1024 }, async (req) => {
    const parsed = pair
      .extend({ data: z.unknown(), password: z.string().min(1).max(512), confirmation: z.string() })
      .strict()
      .safeParse(req.body);
    if (!parsed.success || !config.secretKey) throw new ApiError(400, 'Invalid archive configuration');
    const { source, target, password, data, confirmation } = parsed.data,
      ctx = req.ctx!;
    await reauth(ctx, password);
    if (confirmation !== 'ARCHIVE ' + target) throw new ApiError(403, 'Denied');
    const a = await service.migrationClient(ctx, source),
      b = await service.migrationClient(ctx, target, true);
    if (a.site.engine === b.site.engine) throw new ApiError(409, 'Different engines required');
    const prefix = historyKey(b.site.id) + a.site.id + ':';
    const records = await db.orm
      .select()
      .from(appSettings)
      .where(
        and(
          like(appSettings.key, prefix + '%'),
          sql`${appSettings.value}->>'state'='verified' and ${appSettings.value}->>'kind' in ('user','channel')`,
        ),
      );
    const links = new Map<string, { targetId: string; identity: string }>();
    for (const { value: v } of records)
      if (v.binding === bind(b.site) && v.sourceBinding === bind(a.site) && typeof v.identity === 'string')
        links.set(a.site.engine + ':' + v.kind + 's:' + v.sourceId, {
          targetId: String(v.targetId),
          identity: v.identity,
        });
    const checked = validateArchive(data, a.site.engine, b.site.engine, links);
    const plain = JSON.stringify(checked.content);
    const receipt = digest([bind(a.site), bind(b.site), digest(plain)]);
    const key = prefix + receipt,
      master = config.secretKey;
    const value = {
      binding: bind(b.site),
      sourceBinding: bind(a.site),
      kind: 'archive',
      state: 'verified',
      counts: checked.counts,
      hash: digest(plain),
    };
    await db.orm.transaction(async (tx) => {
      const saved = await tx
        .insert(appSettings)
        .values({ key, value })
        .onConflictDoNothing()
        .returning({ key: appSettings.key });
      if (!saved.length) throw new ApiError(409, 'Archive already received');
      await tx
        .insert(appSettings)
        .values({ key: 'linked:' + receipt, value: { cipher: encryptSecret(plain, master) } });
      const [read] = await tx
        .select()
        .from(appSettings)
        .where(eq(appSettings.key, 'linked:' + receipt));
      if (!read || decryptSecret(String(read.value.cipher), master) !== plain)
        throw new ApiError(409, 'Readback failed');
    });
    await writeAudit(db, {
      actor: ctx.email,
      siteId: b.site.id,
      action: 'migration.archive',
      payload: { receipt, counts: checked.counts },
      ok: true,
    });
    return { receipt, counts: checked.counts };
  });
  app.get(base + '/archive', async (req, reply) => {
    const ctx = req.ctx!;
    requireRoot(ctx);
    const p = pair
      .extend({ receipt: z.string().regex(/^[a-f0-9]{64}$/), verify: z.literal('1').optional() })
      .safeParse(req.query);
    if (!p.success || !config.secretKey || ctx.memberId) throw new ApiError(403, 'Denied');
    const { source, target, receipt } = p.data;
    const a = await service.migrationIdentity(ctx, source),
      b = await service.migrationIdentity(ctx, target);
    const [log] = await db.orm
      .select()
      .from(appSettings)
      .where(eq(appSettings.key, historyKey(b.id) + a.id + ':' + receipt));
    if (!log || log.value.state !== 'verified' || log.value.kind !== 'archive' || log.value.binding !== bind(b))
      throw new ApiError(404, 'Unavailable');
    const [read] = await db.orm
      .select()
      .from(appSettings)
      .where(eq(appSettings.key, 'linked:' + receipt));
    if (!read) throw new ApiError(404, 'Unavailable');
    const plain = decryptSecret(String(read.value.cipher), config.secretKey);
    if (digest(plain) !== log.value.hash || digest([bind(a), bind(b), digest(plain)]) !== receipt)
      throw new ApiError(409, 'Mismatch');
    if (p.data.verify) {
      const { mapped, ...data } = JSON.parse(plain);
      const logs = await db.orm
        .select({ value: appSettings.value })
        .from(appSettings)
        .where(
          and(
            like(appSettings.key, historyKey(b.id) + a.id + ':%'),
            sql`${appSettings.value}->>'state'='verified' and ${appSettings.value}->>'kind' in ('user','channel')`,
          ),
        );
      const links = new Map<string, { targetId: string; identity: string }>();
      for (const { value: v } of logs) {
        if (v.binding === bind(b) && v.sourceBinding === bind(a))
          links.set(a.engine + ':' + v.kind + 's:' + v.sourceId, {
            targetId: String(v.targetId),
            identity: String(v.identity),
          });
      }
      const { counts, content } = validateArchive({ ...data, review: {} }, a.engine, b.engine, links);
      if (
        digest(content.mapped) !== digest(mapped) ||
        Object.entries(counts).some(([k, n]) => (log.value.counts as Record<string, number>)[k] !== n)
      )
        throw new ApiError(409, 'Inconsistent archive');
      const report = Object.entries(counts).map(([kind, count]) => ({ kind, count, sha256: digest(data[kind]) }));
      await writeAudit(db, {
        actor: ctx.email,
        siteId: b.id,
        action: 'migration.verify',
        payload: { receipt, counts },
        ok: true,
      });
      return reply.header('cache-control', 'no-store').send({ report, totals:reconcileBills(data.bills), receipts: Object.keys(mapped).length });
    }
    await writeAudit(db, {
      actor: ctx.email,
      siteId: b.id,
      action: 'migration.export',
      payload: { receipt },
      ok: true,
    });
    return reply
      .header('cache-control', 'no-store')
      .header('content-disposition', 'attachment; filename="migration.json"')
      .type('application/json')
      .send(plain);
  });
  app.post(base + '/repair', async (req) => {
    const ctx = req.ctx!,
      parsed = pair
        .extend({
          receipt: z.string().regex(/^[a-f0-9]{64}$/),
          password: z.string().min(1).max(512),
          confirmation: z.string(),
        })
        .strict()
        .safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, 'Invalid receipt');
    const { source, target, password, receipt, confirmation } = parsed.data;
    await reauth(ctx, password);
    if (confirmation !== 'REPAIR ' + target) throw new ApiError(403, 'Denied');
    const a = { site: await service.migrationIdentity(ctx, source) },
      b = await service.migrationClient(ctx, target, true);
    if (active.has(b.site.id)) throw new ApiError(409, 'Busy');
    active.add(b.site.id);
    try {
      const key = historyKey(b.site.id) + a.site.id + ':' + receipt;
      const [row] = await db.orm.select().from(appSettings).where(eq(appSettings.key, key));
      const v = row?.value;
      if (
        !v ||
        v.kind !== 'channel' ||
        v.state !== 'verified' ||
        v.binding !== bind(b.site) ||
        v.sourceBinding !== bind(a.site) ||
        !Array.isArray(v.models) ||
        !v.fixedHash
      )
        throw new ApiError(409, 'Invalid receipt');
      const id = String(v.targetId),
        priority = b.site.engine === 'sub2api';
      const inspect = async () => {
        const item = (await service.listChannels(ctx, target)).find((r) => r.id === id);
        if (
          !item?.enabled ||
          routeHash(priority ? { ...item, priority: 0 } : { ...item, models: [] }) !== v.fixedHash
        )
          throw new ApiError(409, 'Channel changed');
        return item;
      };
      const before = await inspect();
      const matches = (item: typeof before) =>
        priority
          ? item.priority === v.priority
          : digest([...item.models].sort()) === digest([...(v.models as string[])].sort());
      if (matches(before) && routeHash(before) === v.hash) return { changed: false };
      const claim = await db.orm
        .update(appSettings)
        .set({ value: { ...v, state: 'review' } })
        .where(and(eq(appSettings.key, key), sql`${appSettings.value} = ${JSON.stringify(v)}::jsonb`))
        .returning({ key: appSettings.key });
      if (!claim.length) throw new ApiError(409, 'Busy');
      let ok = false;
      try {
        if (routeHash(await inspect()) !== routeHash(before)) throw new ApiError(409, 'Channel changed');
        if (!matches(before))
          await service.updateChannel(
            ctx,
            target,
            id,
            priority ? { priority: v.priority as number } : { models: v.models as string[] },
          );
        const after = await inspect();
        if (!matches(after)) throw new ApiError(409, 'Review channel');
        await db.orm
          .update(appSettings)
          .set({ value: { ...v, hash: routeHash(after) }, updatedAt: new Date().toISOString() })
          .where(eq(appSettings.key, key));
        ok = true;
        return { changed: true };
      } finally {
        await writeAudit(db, { actor: ctx.email, action: 'migration.repair', ok, payload: { receipt, id } });
      }
    } finally {
      active.delete(b.site.id);
    }
  });
  app.post(base + '/rollback', async (req) => {
    const ctx = req.ctx!,
      parsed = pair
        .extend({
          receipt: z.string().regex(/^[a-f0-9]{64}$/),
          password: z.string().min(1).max(512),
          confirmation: z.string(),
        })
        .strict()
        .safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, 'Invalid receipt');
    const { source, target, password, receipt, confirmation } = parsed.data;
    await reauth(ctx, password);
    if (confirmation !== 'ROLLBACK ' + target) throw new ApiError(403, 'Denied');
    const a = { site: await service.migrationIdentity(ctx, source) },
      b = await service.migrationClient(ctx, target, true);
    if (active.has(b.site.id)) throw new ApiError(409, 'Busy');
    active.add(b.site.id);
    try {
      const key = historyKey(b.site.id) + a.site.id + ':' + receipt;
      const [row] = await db.orm.select().from(appSettings).where(eq(appSettings.key, key));
      const v = row?.value;
      if (!v || v.binding !== bind(b.site) || v.state !== 'verified' || !v.hash)
        throw new ApiError(409, 'Not reversible');
      if (v.kind === 'archive') {
        await db.orm.transaction(async (tx) => {
          const claimed = await tx
            .update(appSettings)
            .set({ value: { ...v, state: 'disabled' }, updatedAt: new Date().toISOString() })
            .where(and(eq(appSettings.key, key), sql`${appSettings.value}->>'state'='verified'`))
            .returning({ key: appSettings.key });
          if (!claimed.length) throw new ApiError(409, 'Busy');
          await tx.delete(appSettings).where(eq(appSettings.key, 'linked:' + receipt));
        });
        await writeAudit(db, {
          actor: ctx.email,
          siteId: b.site.id,
          action: 'migration.archive.rollback',
          payload: { receipt },
          ok: true,
        });
        return { disabled: true };
      }
      const id = String(v.targetId);
      const inspect = async () => {
        if (v.kind === 'channel') {
          const item = (await service.listChannels(ctx, target)).find((r) => r.id === id);
          return item && routeHash(item) === v.hash ? item.enabled : undefined;
        }
        const item = (await b.client.users.list({ search: String(v.search) })).find((x) => x.id === id);
        return item && item.role === 'user' && customerHash(item) === v.hash
          ? item.status === 'active'
          : undefined;
      };
      if ((await inspect()) !== true) throw new ApiError(409, 'Target changed');
      const claim = await db.orm
        .update(appSettings)
        .set({ value: { ...v, state: 'reverting' } })
        .where(and(eq(appSettings.key, key), sql`${appSettings.value}->>'state'='verified'`))
        .returning({ key: appSettings.key });
      if (!claim.length) throw new ApiError(409, 'Busy');
      let ok = false;
      try {
        if (v.kind === 'channel') await service.updateChannel(ctx, target, id, { enabled: false });
        else await b.client.users.setStatus(id, 'disabled');
        ok = (await inspect()) === false;
      } finally {
        await db.orm
          .update(appSettings)
          .set({ updatedAt: new Date().toISOString(), value: { ...v, state: ok ? 'disabled' : 'review' } })
          .where(eq(appSettings.key, key));
        await writeAudit(db, {
          actor: ctx.email,
          siteId: b.site.id,
          action: 'migration.rollback',
          payload: { receipt, kind: v.kind, targetId: id },
          ok,
        });
      }
      if (!ok) throw new ApiError(409, 'Review required');
      return { disabled: true };
    } finally {
      active.delete(b.site.id);
    }
  });
  for (const apply of [false, true]) {
    app.route({
      method: apply ? 'POST' : 'GET',
      url: '/api/admin/migration/' + (apply ? 'apply' : 'preview'),
      async handler(req) {
        const ctx = req.ctx!;
        requireRoot(ctx);
        if (ctx.memberId) throw new ApiError(403, 'Owner required');
        const schema = pair
          .extend({
            digest: z.string().length(64),
            confirmation: z.string(),
            password: z.string().min(1).max(512),
          })
          .strict();
        const parsed = apply ? schema.safeParse(req.body) : pair.strict().safeParse(req.query);
        if (!parsed.success || parsed.data.source === parsed.data.target) throw new ApiError(400, 'Invalid pair');
        const { source, target } = parsed.data;
        if (apply) {
          const body = schema.parse(req.body);
          if (config.demo || body.confirmation !== 'IMPORT ' + target) throw new ApiError(403, 'Denied');
          await reauth(ctx, body.password);
        }
        const a = await service.migrationClient(ctx, source),
          b = await service.migrationClient(ctx, target, apply);
        if (
          a.site.engine === b.site.engine ||
          a.site.baseUrl === b.site.baseUrl ||
          !a.client.users.listAll ||
          !b.client.users.listAll
        )
          throw new ApiError(409, 'Different engines required');
        if (active.has(b.site.id)) throw new ApiError(409, 'Busy');
        active.add(b.site.id);
        try {
          const [src, dst] = await Promise.all([a.client.users.listAll(), b.client.users.listAll()]);
          const rows = classify(src, dst, b.site.engine);
          const pending = rows.filter((r) => r.status === 'ready').slice(0, 50);
          const fingerprint = digest([
            a.site.id,
            b.site.id,
            a.site.baseUrl,
            b.site.baseUrl,
            rows,
            dst.map((x) => [x.userId, x.username, x.email, x.role, x.status]),
          ]);
          const counts: Record<string, number> = {};
          for (const row of rows) counts[row.status] = (counts[row.status] ?? 0) + 1;
          if (!apply)
            return {
              counts,
              rows: [...pending, ...rows.filter((r) => r.status !== 'ready').slice(0, 50)],
              batch: pending.map((x) => x.id),
              digest: fingerprint,
              writable: !config.demo && !b.site.readonly && !!b.client.users.importUser,
            };
          if (fingerprint !== schema.parse(req.body).digest || !pending.length || !b.client.users.importUser)
            throw new ApiError(409, 'Refresh preview');
          const results = [];
          for (const row of pending) {
            const key =
              'migration:' +
              b.site.id +
              ':' +
              digest(b.site.engine === 'newapi' ? row.username.toLowerCase() : row.email);
            const value = { source: a.site.id, sourceId: row.id, target: b.site.id, state: 'pending' };
            const claimed = await db.orm
              .insert(appSettings)
              .values({ key, value })
              .onConflictDoNothing()
              .returning({ key: appSettings.key });
            if (!claimed.length) {
              results.push({ id: row.id, status: 'conflict' });
              continue;
            }
            const receipt = digest([bind(a.site), bind(b.site), row.id, key]);
            const logKey = historyKey(b.site.id) + a.site.id + ':' + receipt;
            const log = {
              kind: 'user',
              identity: b.site.engine === 'newapi' ? row.username.toLowerCase() : row.email,
              sourceBinding: bind(a.site),
              sourceId: row.id,
              binding: bind(b.site),
              state: 'pending',
              search: row.username,
            };
            await db.orm.insert(appSettings).values({ key: logKey, value: log });
            let hash: string | undefined;
            let targetId: number | undefined;
            try {
              await b.client.users.importUser({
                username: row.username,
                email: row.email,
                balance: row.balance!,
                password: randomPassword(32),
              });
              const matches = (
                await b.client.users.list({ search: b.site.engine === 'newapi' ? row.username : row.email })
              ).filter((x) =>
                b.site.engine === 'newapi' ? x.username === row.username : x.email?.toLowerCase() === row.email,
              );
              const found = matches[0];
              if (
                matches.length === 1 &&
                found?.role === 'user' &&
                found.status === 'active' &&
                found.balance === row.balance &&
                Number.isSafeInteger(Number(found.id))
              ) {
                targetId = Number(found.id);
                hash = customerHash(found);
              }
            } catch {}
            const status = targetId ? 'verified' : 'review';
            await db.orm
              .update(appSettings)
              .set({ value: { ...value, state: status, targetId: targetId ?? null } })
              .where(eq(appSettings.key, key));
            await writeAudit(db, {
              actor: ctx.email,
              siteId: b.site.id,
              action: 'migration.user',
              payload: { source: a.site.id, sourceId: row.id, targetId: targetId ?? null },
              ok: !!targetId,
            });
            await db.orm
              .update(appSettings)
              .set({ value: { ...log, state: status, targetId: targetId ?? null, hash: hash ?? null } })
              .where(eq(appSettings.key, logKey));
            results.push({ id: row.id, status, targetId, receipt });
            if (!targetId) break;
          }
          return { results };
        } finally {
          active.delete(b.site.id);
        }
      },
    });
  }
}
