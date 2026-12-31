import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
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
          const [op] = await db.orm.select().from(operators).where(eq(operators.id, ctx.operatorId));
          if (!op || !(await verifyPassword(body.password, op.passwordHash))) throw new ApiError(403, 'Denied');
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
              )
                targetId = Number(found.id);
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
            results.push({ id: row.id, status, targetId });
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
