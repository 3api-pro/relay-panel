// Dedicated acceptance test. Never open RP_DB or use a real site's backups.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { makeDb, runMigrations } from '../packages/orchestrator/dist/db/client.js';
import { loadConfig } from '../packages/orchestrator/dist/config.js';

import { performPanelBackup } from '../packages/orchestrator/dist/operations/backup.js';

import { replicate } from '../packages/orchestrator/dist/operations/offsite.js';
import { recover } from '../packages/orchestrator/dist/operations/recovery.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { unlink } from 'node:fs/promises';
const destination = process.env.RP_DRILL_SSH;
if (
  !destination ||
  !/^[a-zA-Z0-9][a-zA-Z0-9.-]*:(?:[a-zA-Z]:)?\/[a-zA-Z0-9_./-]+$/.test(destination) ||
  destination.includes('..')
)
  throw Error('RP_DRILL_SSH must be an SSH alias and absolute directory');
const scp = (from, to) =>
  promisify(execFile)('scp', ['-B', '-o', 'StrictHostKeyChecking=yes', from, to], { timeout: 120000 });
const dir = await mkdtemp(join(tmpdir(), 'relay-cloud-check-'));
process.env.RP_BACKUP_KEY = randomBytes(32).toString('hex');
const config = loadConfig({
  RP_DB: 'pglite:memory',
  RP_BACKUP_DIRECTORY: dir,
  RP_SECRET_KEY: randomBytes(32).toString('hex'),
});
const db = await makeDb('pglite:memory');
try {
  await runMigrations(db);
  const start = Date.now();
  const b = await performPanelBackup(db, config, 'remote-drill');
  const file = join(b.folder, b.file);
  const remote = destination + '/' + b.sha256 + '.rpb';
  const store = {
    provider: 'ssh',
    async put(_, path) {
      await scp(path, remote);
    },
    async get(_, path) {
      await scp(remote, path);
    },
  };
  await replicate(store, Buffer.from(process.env.RP_BACKUP_KEY, 'hex'), file, 'pglite', b.sha256);
  await unlink(file);
  const restored = await recover(db, config, Number(b.backupId), 'remote-drill', true, store);
  if (!restored.tables) throw Error('Empty restore');
  console.log(JSON.stringify({ tables: restored.tables, ms: Date.now() - start, object: b.sha256 + '.rpb' }));
} finally {
  await db.close();
  await rm(dir, { force: true, recursive: true });
}
