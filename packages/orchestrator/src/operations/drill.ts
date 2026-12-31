import { cloud } from './cloud.js';
import type { Db } from '../db/client.js';
import type { Config } from '../config.js';
import { appSettings, backupRuns } from '../db/schema.js';
import { performPanelBackup } from './backup.js';
import { randomUUID } from 'node:crypto';
import { writeAudit } from '../audit.js';
import { eq, and, sql } from 'drizzle-orm';
import { recover } from './recovery.js';
import { latestSuccessfulBackup } from './backupCatalog.js';
import { backupFiles } from './backupFiles.js';
import { objectStore, offsiteKey, replicate } from './offsite.js';
import { ApiError } from '../auth/rbac.js';
const key = 'operations.drill';
const tasks = new WeakMap<Db, Promise<unknown>>();
const interval = () => {
  const n = Number(process.env.RP_DRILL_INTERVAL_MS);
  return Number.isSafeInteger(n) && n >= 60000 ? n : 0;
};
export async function evidence(db: Db) {
  const [last] = await db.orm.select().from(appSettings).where(eq(appSettings.key, key));
  const latest = await latestSuccessfulBackup(db);
  const v = last?.value;
  const current =
    !!latest &&
    latest.ageMs <= 48 * 3600000 &&
    latest.backup.id === v?.id &&
    Date.now() - Number(v?.at) < 48 * 3600000;
  const { targets, view } = await cloud(db);
  const ageHours = latest ? Math.round(latest.ageMs / 36000) / 100 : null;
  const risk = !current || !v?.restored ? 'critical' : !targets.length ? 'local-only' : 'healthy';
  const replicated =
    targets.length &&
    targets.every(
      (p) =>
        Array.isArray(v?.copies) &&
        v.copies.some(
          (c) =>
            c.provider === p &&
            c.verified &&
            c.restored &&
            c.bucket === view.find((t) => t.provider === p)?.bucket &&
            c.region === view.find((t) => t.provider === p)?.region,
        ),
    );
  return {
    last: v ?? null,
    ageHours,
    destinations: view,
    risk: risk === 'healthy' && !replicated ? 'unverified' : risk,
    automatic: interval() >= 60000,
    targets,
    running: tasks.has(db),
    score: current ? (v?.restored ? 80 : 0) + (replicated ? 20 : 0) : 0,
  };
}
export async function drill(db: Db, config: Config, actor: string) {
  if (config.demo || tasks.has(db)) throw new ApiError(409, 'Unavailable');
  const job = (async () => {
    const at = Date.now();
    let latest = await latestSuccessfulBackup(db);
    if (actor === 'scheduler' && (!latest || latest.ageMs > 86400000)) {
      await performPanelBackup(db, config, actor);
      latest = await latestSuccessfulBackup(db);
    }
    if (!latest) throw new ApiError(409, 'Backup required');
    const id = latest.backup.id;
    const [row] = await db.orm.select().from(backupRuns).where(eq(backupRuns.id, id));
    const copies = [];
    let restored = false,
      tables = 0,
      changed = 0;
    try {
      const result = await recover(db, config, id, actor, true);
      restored = true;
      tables = result.tables;
      changed = result.differences.length;
    } catch {}
    if (row?.sha256) {
      const { env, view } = await cloud(db);
      for (const { provider, bucket, region } of view) {
        try {
          const store = await objectStore(provider, env);
          const uploaded = restored ? await replicate(
            store,
            offsiteKey(),
            (await backupFiles(config, row)).archive,
            row.databaseKind,
            row.sha256,
          ) : { provider, verified:true, fallback:true };
          const restoredCopy = await recover(db, config, id, actor, true, store);
          if (restored && restoredCopy.tables !== tables) throw Error('Remote inventory mismatch');
          copies.push({ bucket, region, ...uploaded, restored: true, tables: restoredCopy.tables });
        } catch {
          copies.push({ provider, verified: false });
        }
      }
    }
    const value = { id, at, restored, tables, changed, copies, ms: Date.now() - at };
    await db.orm
      .insert(appSettings)
      .values({ key, value })
      .onConflictDoUpdate({ target: appSettings.key, set: { value, updatedAt: new Date().toISOString() } });
    await writeAudit(db, {
      actor,
      action: 'operations.drill',
      ok: restored && copies.every((c) => c.verified),
      payload: {
        id,
        ms: value.ms,
        tables,
        changed,
        providers: copies.map((c) => ({ provider: c.provider, ok: c.verified })),
      },
    });
    return value;
  })();
  tasks.set(db, job);
  try {
    return await job;
  } finally {
    tasks.delete(db);
  }
}
export function drillWorker(db: Db, config: Config) {
  if (config.demo || !(interval() >= 60000)) return;
  const run = async () => {
    const lease = 'operations.drill.lease',
      owner = randomUUID();
    const now = sql`(extract(epoch from clock_timestamp())*1000)::bigint`;
    const value = { owner, until: Date.now() + 3600000 };
    const claim = await db.orm
      .insert(appSettings)
      .values({ key: lease, value })
      .onConflictDoUpdate({
        target: appSettings.key,
        set: { value },
        setWhere: sql`(${appSettings.value}->>'until')::bigint < ${now}`,
      })
      .returning({ key: appSettings.key });
    if (!claim.length) return;
    try {
      const { last } = await evidence(db);
      if (!last || Date.now() - Number(last.at) >= interval()) await drill(db, config, 'scheduler');
    } finally {
      await db.orm
        .delete(appSettings)
        .where(and(eq(appSettings.key, lease), sql`${appSettings.value}->>'owner'=${owner}`));
    }
  };
  let current: Promise<void> | undefined;
  const tick = () => {
    if (!current)
      current = run()
        .catch(() => console.warn('Drill unavailable'))
        .finally(() => {
          current = undefined;
        });
  };
  const initial = setTimeout(tick, 30000);
  const timer = setInterval(tick, Math.min(60000, interval()));
  return async () => {
    clearTimeout(initial);
    clearInterval(timer);
    await current;
    await tasks.get(db)?.catch(() => {});
  };
}
