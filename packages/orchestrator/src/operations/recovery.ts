import { retrieve, offsiteKey, type Store } from './offsite.js';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { copyFile, mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { PGlite } from '@electric-sql/pglite';
import { backupRuns } from '../db/schema.js';
import type { Db } from '../db/client.js';
import type { Config } from '../config.js';
import { pgEnvFromUrl } from '../cli/backupCmds.js';
import { verifyBackup } from './backupCatalog.js';
import { backupFiles, inspectBackupFile } from './backupFiles.js';
import { ApiError } from '../auth/rbac.js';
import { writeAudit } from '../audit.js';

const active = new WeakSet<Db>();
// No client-supplied file paths, database names, SQL, or connection strings.
export async function recover(db: Db, config: Config, id: number, actor: string, drill = false, store?: Store) {
  if (config.demo || active.has(db)) throw new ApiError(409, 'Recovery unavailable');
  active.add(db);
  const name = 'recovery_' + randomUUID().replaceAll('-', '');
  const scope = { backupId: id, name, kind: db.kind, source: store?.provider ?? 'local' };
  let created = false;
  const dir = join(config.backupDirectory, name);
  try {
    const [row] = await db.orm.select().from(backupRuns).where(eq(backupRuns.id, id));
    if (
      !row ||
      row.status !== 'succeeded' ||
      row.databaseKind !== db.kind ||
      !row.bytes ||
      !row.sha256 ||
      row.excludedTables.length
    )
      throw new ApiError(409, 'A complete backup for this database is required');
    if (db.kind === 'pglite' && row.bytes > 512 * 1024 * 1024)
      throw new ApiError(409, 'Use offline recovery for archives over 512 MiB');
    if (!store) {
      const check = await verifyBackup(db, config, id, actor);
      if (check.check.status !== 'verified') throw new ApiError(409, 'Backup verification failed');
    }
    await writeAudit(db, { actor, action: 'operations.restore.started', payload: scope, ok: true });
    await mkdir(dir, { mode: 0o700 });
    created = true;
    const archive = join(dir, 'source');
    if (store) await retrieve(store, offsiteKey(), 'relay-panel/' + db.kind + '/' + row.sha256 + '.rpb', archive);
    else await copyFile((await backupFiles(config, row)).archive, archive);
    const hash = await inspectBackupFile(archive, AbortSignal.timeout(600000), row.bytes);
    if (hash.sha256 !== row.sha256) throw new ApiError(409, 'Backup changed');
    const inventory = async (query: (sql: string) => Promise<Record<string, unknown>[]>) => {
      const tables = await query("select tablename from pg_tables where schemaname='public' order by tablename");
      const counts: Record<string, string> = {};
      for (const { tablename } of tables) {
        if (typeof tablename !== 'string' || !/^[a-z][a-z0-9_]*$/.test(tablename)) throw Error();
        const [v] = await query('select count(*)::text as total from public."' + tablename + '"');
        counts[tablename] = String(v!.total);
      }
      if (!counts.schema_migrations || !counts.operators || !counts.sites) throw Error();
      return counts;
    };
    let restored: Record<string, string>;
    if (db.kind === 'pglite') {
      const target = join(dir, 'database');
      const lite = await PGlite.create(target, {
        loadDataDir: new Blob([new Uint8Array(await readFile(archive))]),
      });
      await lite.close();
      const reopened = await PGlite.create(target);
      try {
        restored = await inventory(async (sql) => (await reopened.query<Record<string, unknown>>(sql)).rows);
      } finally {
        await reopened.close();
      }
    } else {
      const pg = (await import('pg')).default;
      const admin = new pg.Client({ connectionString: config.dbUrl });
      await admin.connect();
      let pgCreated = false;
      try {
        await admin.query('CREATE DATABASE ' + name + ' TEMPLATE template0 ALLOW_CONNECTIONS false');
        pgCreated = true;
        await admin.query('REVOKE ALL ON DATABASE ' + name + ' FROM PUBLIC');
        await admin.query('ALTER DATABASE ' + name + ' ALLOW_CONNECTIONS true');
        const url = new URL(config.dbUrl);
        url.pathname = '/' + name;
        url.searchParams.delete('database');
        url.searchParams.delete('dbname');
        await promisify(execFile)(
          'pg_restore',
          ['--exit-on-error', '--single-transaction', '--no-owner', '--no-acl', '--dbname', name, archive],
          { env: { ...process.env, ...pgEnvFromUrl(url.toString()) }, timeout: 600000 },
        );
        const copy = new pg.Client({ connectionString: url.toString() });
        await copy.connect();
        try {
          if ((await copy.query('select current_database() as name')).rows[0].name !== name) throw Error();
          restored = await inventory(async (sql) => (await copy.query(sql)).rows);
        } finally {
          await copy.end();
        }
      } finally {
        if (drill && pgCreated) await admin.query('DROP DATABASE ' + name).finally(() => admin.end());
        else await admin.end();
      }
    }
    const current = await inventory((sql) => db.query(sql));
    const differences = [...new Set([...Object.keys(current), ...Object.keys(restored)])]
      .filter((table) => current[table] !== restored[table])
      .map((table) => ({ table, live: current[table] ?? null, copy: restored[table] ?? null }));
    const result = {
      ...scope,
      target: db.kind === 'pg' ? name : name + '/database',
      tables: Object.keys(restored).length,
      differences,
    };
    await writeAudit(db, {
      actor,
      action: 'operations.restore.completed',
      payload: { ...scope, tables: result.tables, changed: differences.length },
      ok: true,
    });
    return result;
  } catch (error) {
    await writeAudit(db, { actor, action: 'operations.restore.failed', payload: scope, ok: false });
    if (error instanceof ApiError) throw error;
    throw new ApiError(500, 'Recovery failed. Inspect isolated target / 恢复失败，请检查隔离目标 ' + name);
  } finally {
    active.delete(db);
    if (created) await rm(drill ? dir : join(dir, 'source'), { force: true, recursive: drill }).catch(() => {});
  }
}
