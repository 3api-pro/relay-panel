import { state, unlocked } from './settlement.js';
import { randomUUID } from 'node:crypto';
import { and, eq, inArray, like, sql } from 'drizzle-orm';
import type { EngineAdminClient, EngineKind } from '@relay-panel/adapter-core';
import type { Db } from '../db/client.js';
import { appSettings, sites, type SiteRow } from '../db/schema.js';
import { locked, readState, saveState } from '../db/state.js';
import { addDaysStr, beijingTodayStr, instOf, type CrmDeps } from '../customers/service.js';
import { makeCredentialStoreV2 } from '../credstore.js';
import { writeAudit } from '../audit.js';
import { ApiError } from '../auth/rbac.js';
import { scan, closeDay, dates, type Book, type Posting } from './books.js';

const prefix = 'books.v1.';
export const jobKey = (id: number) => prefix + 'job.' + id;
export const bookKey = (id: number, d: string) => prefix + 'day.' + id + '.' + d;
export const journalKey = (id: number) => prefix + 'journal.' + id;
export type Job = {
  site: number;
  auto: boolean;
  cursor: string;
  through: string;
  next: string;
  last: string;
  error: string;
  lease: string;
  until: number;
};
export const idle = (id: number): Job => ({
  site: id,
  auto: false,
  cursor: '',
  through: '',
  next: '',
  last: '',
  error: '',
  lease: '',
  until: 0,
});
export const getJob = (db: Db, id: number) => readState(db, jobKey(id), idle(id));
export const journal = async (db: Db, id: number) =>
  (await readState<{ items: Posting[] }>(db, journalKey(id), { items: [] })).items;
export async function books(db: Db, id: number, days: string[], compact = false) {
  if (!days.length) return [];
  const rows = await db.orm
    .select({ value: compact ? sql`jsonb_set(${appSettings.value},'{lines}','[]'::jsonb)` : appSettings.value })
    .from(appSettings)
    .where(
      inArray(
        appSettings.key,
        days.map((day) => bookKey(id, day)),
      ),
    );
  return rows.map((r) => r.value as Book).sort((a, b) => a.day.localeCompare(b.day));
}
export async function reprice(tx: Db, site: SiteRow, entries: Posting[], affected: Posting) {
  for (const raw of await books(tx, site.id, dates(affected.day, affected.end ?? affected.day))) {
    await saveState(tx, bookKey(site.id, raw.day), closeDay(raw, entries, site.engine));
  }
}
export async function clientFor(deps: CrmDeps, site: SiteRow) {
  return deps.adapters[site.engine as EngineKind].connect(
    instOf(site),
    makeCredentialStoreV2(deps.db, deps.config),
  );
}
export async function collectDay(client: EngineAdminClient, site: SiteRow, day: string, items: Posting[]) {
  const data = await scan(client.stats, site.engine, day, day);
  return closeDay({ ...data, day, time: Date.now() }, items, site.engine);
}
export async function enqueue(db: Db, site: SiteRow, actor: string, from: string, to: string, auto: boolean) {
  const key = jobKey(site.id);
  return locked(db, key, async (tx) => {
    unlocked(await state(tx, site.id), from, to);
    const job = await getJob(tx, site.id);
    if (job.until > Date.now() || (job.cursor && !job.error)) throw new ApiError(409, '采集任务尚未结束');
    const next = {
      ...idle(site.id),
      auto,
      cursor: from,
      through: to,
      next: job.auto ? job.next : '',
      last: job.last,
    };
    await saveState(tx, key, next);
    await writeAudit(tx, {
      siteId: site.id,
      actor,
      action: 'books.collect',
      payload: { from, to, auto },
      ok: true,
    });
    return next;
  });
}
// A day is the atomic checkpoint. A failed refresh never replaces the last complete version.
export async function step(deps: CrmDeps, id: number) {
  const { db } = deps;
  if (deps.config.demo) return false;
  const key = jobKey(id),
    lease = randomUUID();
  const day = await locked(db, key, async (tx) => {
    const job = await getJob(tx, id);
    if (job.until > Date.now() || job.error) return null;
    const yesterday = addDaysStr(beijingTodayStr(), -1);
    if (!job.cursor && job.auto && job.next && job.next <= yesterday) {
      job.cursor = job.next;
      job.through = yesterday;
    }
    if (!job.cursor) return null;
    await saveState(tx, key, { ...job, lease, until: Date.now() + 900000 });
    return job.cursor;
  });
  if (!day) return false;
  try {
    const [site] = await db.orm
      .select()
      .from(sites)
      .where(and(eq(sites.id, id), eq(sites.status, 'active')));
    if (!site) throw new Error();
    const client = await clientFor(deps, site);
    const raw = await scan(client.stats, site.engine, day, day);
    return await locked(db, key, async (tx) => {
      const job = await getJob(tx, id);
      if (job.lease !== lease) return false;
      unlocked(await state(tx, id), day);
      const book = closeDay({ ...raw, day, time: Date.now() }, await journal(tx, id), site.engine);
      await saveState(tx, bookKey(id, day), book);
      const next = addDaysStr(day, 1);
      const cursor = day < job.through ? next : '';
      await saveState(tx, key, {
        ...job,
        cursor,
        last: day,
        next: job.auto && job.next && job.next !== day ? job.next : next,
        lease: '',
        until: 0,
      });
      await writeAudit(tx, {
        siteId: id,
        actor: 'system:books',
        action: 'books.day',
        payload: { day, count: book.scanned, issues: book.issues },
        ok: true,
      });
      return !!cursor;
    });
  } catch {
    await locked(db, key, async (tx) => {
      const job = await getJob(tx, id);
      if (job.lease === lease) {
        await saveState(tx, key, { ...job, error: day, lease: '', until: 0 });
        await writeAudit(tx, {
          siteId: id,
          actor: 'system:books',
          action: 'books.day',
          payload: { day },
          ok: false,
        });
      }
    });
    return false;
  }
}
export function worker(deps: CrmDeps) {
  let active: Promise<void> | undefined,
    closing = false;
  async function run() {
    const rows = await deps.db.orm
      .select()
      .from(appSettings)
      .where(like(appSettings.key, prefix + 'job.%'));
    for (const row of rows) {
      const job = row.value as Job;
      if (closing) break;
      if (job.error || (!job.cursor && !job.auto)) continue;
      for (let n = 0; n < 7 && !closing; n++) if (!(await step(deps, job.site))) break;
    }
  }
  function tick() {
    if (!closing && !active && !deps.config.demo)
      active = run()
        .catch(() => console.warn('Book collector paused'))
        .finally(() => {
          active = undefined;
        });
  }
  const timer = setInterval(tick, 30000);
  timer.unref();
  return {
    tick,
    async stop() {
      closing = true;
      clearInterval(timer);
      await active;
    },
  };
}
export const lockSite = <T>(db: Db, id: number, fn: (tx: Db) => Promise<T>) => locked(db, jobKey(id), fn);
