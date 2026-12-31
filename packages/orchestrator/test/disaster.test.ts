import { expect, it } from 'vitest';
import { mkdtemp, readFile, writeFile, rm, copyFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes, createHash } from 'node:crypto';
import { makeTestServer } from './helpers.js';
import { replicate, retrieve } from '../src/operations/offsite.js';
import { drill, evidence } from '../src/operations/drill.js';
import { performPanelBackup } from '../src/operations/backup.js';
import { databaseSwitch, identity } from '../src/system/database-switch.js';
import { recover } from '../src/operations/recovery.js';
it('checks encrypted round trips, bad keys, modification and overwrite protection', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rp-store-'));
  try {
    const file = join(dir, 'original'),
      remote = join(dir, 'remote'),
      out = join(dir, 'out');
    const key = randomBytes(32),
      data = randomBytes(50000);
    await writeFile(file, data);
    const store = {
      provider: 'local',
      put: (_: string, p: string) => copyFile(p, remote),
      get: (_: string, p: string) => copyFile(remote, p),
    };
    const { name } = await replicate(store, key, file, 'pg', createHash('sha256').update(data).digest('hex'));
    expect((await readFile(remote)).includes(data)).toBe(false);
    await expect(retrieve(store, randomBytes(32), name, out)).rejects.toThrow();
    await retrieve(store, key, name, out);
    await expect(retrieve(store, key, name, out)).rejects.toThrow();
    expect((await readFile(out)).equals(data)).toBe(true);
    const bad = await readFile(remote);
    bad[20] = bad[20]! ^ 1;
    await writeFile(remote, bad);
    await expect(retrieve(store, key, name, out + '2')).rejects.toThrow();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
it('drills on a private copy and reverts the pointer after a failed boot', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rp-drill-'));
  const ts = await makeTestServer({ config: { backupDirectory: dir } });
  try {
    const actor = 'root@example.org';
    await ts.seedLogin({ email: actor, password: 'correct-password', role: 'root' });
    const { db, config } = ts;
    const [op] = await db.query<{ password_hash: string }>('select password_hash from operators where email=$1', [
      actor,
    ]);
    const result = await performPanelBackup(db, config);
    expect((await drill(db, config, actor)).restored).toBe(true);
    expect((await evidence(db)).score).toBe(80);
    expect((await readdir(dir)).filter((s) => s.startsWith('recovery_'))).toEqual([]);
    const { name } = await recover(db, config, Number(result.backupId), actor);
    const control = await databaseSwitch({ ...config, dbUrl: 'pglite:memory' }, dir);
    const boots: string[] = [];
    await control.start(
      { actor, name, fingerprint: identity(op!.password_hash, null) },
      {
        async backup() {
          return 1;
        },
        async stop() {},
        async boot() {
          boots.push(control.status().current);
          if (boots.length === 1) throw Error();
        },
        async activate() {},
        async resume() {},
        fatal() {
          boots.push('fatal');
        },
      },
    );
    await expect.poll(() => control.busy, { timeout: 20000 }).toBe(false);
    expect(boots).toEqual([name, '']);
    expect(control.status().phase).toBe('failed');
  } finally {
    await ts.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 60000);

it('recovers from authenticated remote ciphertext after local file loss', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rp-remote-'));
  const ts = await makeTestServer({ config: { backupDirectory: dir } });
  const prior = process.env.RP_BACKUP_KEY;
  try {
    const key = randomBytes(32);
    process.env.RP_BACKUP_KEY = key.toString('hex');
    const result = await performPanelBackup(ts.db, ts.config);
    const file = join(String(result.folder), String(result.file)),
      remote = join(dir, 'object');
    const store = {
      provider: 'fixture',
      put: (_: string, p: string) => copyFile(p, remote),
      get: (_: string, p: string) => copyFile(remote, p),
    };
    await replicate(store, key, file, ts.db.kind, String(result.sha256));
    await rm(file);
    const copy = await recover(ts.db, ts.config, Number(result.backupId), 'test', true, store);
    expect(copy.tables).toBeGreaterThan(10);
    expect(copy.source).toBe('fixture');
  } finally {
    if (prior === undefined) delete process.env.RP_BACKUP_KEY;
    else process.env.RP_BACKUP_KEY = prior;
    await ts.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 60000);
