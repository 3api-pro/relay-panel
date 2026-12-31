import type { Db } from '../db/client.js';
import type { Config } from '../config.js';
import { appSettings, backupRuns } from '../db/schema.js';
import { eq } from 'drizzle-orm';
import { recover } from './recovery.js';
import { latestSuccessfulBackup } from './backupCatalog.js';
import { backupFiles } from './backupFiles.js';
import { providers, objectStore, offsiteKey, replicate } from './offsite.js';
import { ApiError } from '../auth/rbac.js';
const key = 'operations.drill';
const tasks = new WeakMap<Db, Promise<unknown>>();
const interval = () => Number(process.env.RP_DRILL_INTERVAL_MS) || 0;
export async function evidence(db: Db) {
  const [last] = await db.orm.select().from(appSettings).where(eq(appSettings.key, key));
  const latest = await latestSuccessfulBackup(db);
  const v = last?.value;
  const current =
    !!latest &&
    latest.ageMs <= 48 * 3600000 &&
    latest.backup.id === v?.id &&
    Date.now() - Number(v?.at) < 48 * 3600000;
  const targets = providers();
  const replicated =
    targets.length &&
    targets.every((p) => Array.isArray(v?.copies) && v.copies.some((c) => c.provider === p && c.verified));
  return {
    last: v ?? null,
    automatic: interval() >= 60000,
    targets,
    running: tasks.has(db),
    score: current ? (v?.restored ? 80 : 0) + (replicated ? 20 : 0) : 0,
  };
}
export async function drill(db: Db, config: Config, actor: string) {
  if (config.demo || tasks.has(db)) throw new ApiError(409, 'Unavailable');
  const job = (async () => {
    const at = Date.now(),
      latest = await latestSuccessfulBackup(db);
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
    if (restored && row?.sha256) {
      for (const provider of providers()) {
        try {
          copies.push(
            await replicate(
              await objectStore(provider),
              offsiteKey(),
              (await backupFiles(config, row)).archive,
              row.databaseKind,
              row.sha256,
            ),
          );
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
  const timer = setInterval(
    () => void drill(db, config, 'scheduler').catch(() => console.warn('Drill unavailable')),
    Math.min(2147483647, interval()),
  );
  return async () => {
    clearInterval(timer);
    await tasks.get(db)?.catch(() => {});
  };
}
