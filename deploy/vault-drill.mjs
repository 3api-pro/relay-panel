// Run from a private directory with identity, known_hosts and a separate 32-byte key.
import { readFile, readdir, mkdir, mkdtemp, writeFile, rm, stat, rename } from 'node:fs/promises';

import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomBytes, randomInt } from 'node:crypto';
import { spawnSync } from 'node:child_process';
const [root, backups, bin, host] = process.argv.slice(2);
if (!root || !backups || !bin || !/^relayvault@[a-zA-Z0-9.-]+$/.test(host))
  throw Error('Expected release, backup directory, PostgreSQL bin and SSH destination');
const { replicate, retrieve } = await import(
  pathToFileURL(resolve(root, 'packages/orchestrator/dist/operations/offsite.js')).href
);
const key = await readFile('vault.key');
if (key.length !== 32) throw Error('Missing recovery key');
const slot = process.env.RP_ENGINE_SLOT;
if(slot && !/^[1-4]$/.test(slot)) throw Error('Invalid engine slot');
const manifests = [];
for (const dir of await readdir(backups, { withFileTypes: true })) {
  if (!dir.isDirectory() || dir.isSymbolicLink()) continue;
  const folder = join(backups, dir.name);
  try {
    const m = JSON.parse(await readFile(join(folder, 'manifest.json'), 'utf8'));
    if (
      m.format === 2 &&
      m.database === 'pg' &&
      m.file === 'panel.dump' &&
      /^[0-9a-f]{64}$/.test(m.sha256) &&
      Number.isSafeInteger(m.backupId) &&
      Date.parse(m.completedAt) <= Date.now()
    )
      manifests.push({ ...m, path: join(folder, m.file) });
  } catch {}
}
const m = manifests.sort((a, b) => b.backupId - a.backupId)[0];
if (
  !m ||
  Date.now() - Date.parse(m.completedAt) > 36 * 3600000 ||
  m.bytes !== (await stat(m.path)).size ||
  m.bytes > (slot ? 1535 : 127) * 1024 * 1024
)
  throw Error('Recent scheduled backup required');
const start = Date.now();
const tmp = await mkdtemp(resolve('drill-')),
  data = join(tmp, 'pg'),
  restored = join(tmp, 'restored.dump');
const env = {
  ...process.env,
  PGPASSWORD: randomBytes(32).toString('hex'),
  PGHOST: '127.0.0.1',
  PGUSER: 'drill',
  PGDATABASE: 'postgres',
  PGPORT: String(randomInt(32000, 49000)),
};
const ssh = (action, file) => {
  const p = spawnSync(
    process.env.RP_DRILL_PYTHON || 'python3',
    ['-I', 'vault-transfer.py', host, action, m.sha256, ...(file ? [file] : [])],
    { timeout: slot ? 7200000 : 900000, stdio: ['ignore', 'ignore', 'pipe'] },
  );
  if (p.status !== 0) throw Error('SSH ' + action + ' failed ' + p.status);
};
const store = {
  provider: 'ssh',
  async put(_, path) {
    ssh('put', path);
  },
  async get(_, path) {
    ssh('get', path);
  },
};
const pg = (cmd, args) => {
  const p = spawnSync(join(bin, cmd), args, {
    env,
    stdio: cmd === 'pg_ctl' ? 'ignore' : 'pipe',
    timeout: cmd === 'pg_restore' ? 1800000 : 600000,
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  });
  if (p.status !== 0)
    throw Error(cmd + ' failed ' + p.status + ' ' + (cmd === 'initdb' ? p.stderr.slice(-160) : ''));
  return p.stdout;
};
let running = false;
try {
  const name = 'relay-panel/pg/' + m.sha256 + '.rpb';
  try {
    await retrieve(store, key, name, restored);
  } catch (err) {
    if (err.message !== 'SSH get failed 10') throw err;
    await replicate(store, key, m.path, 'pg', m.sha256);
    await retrieve(store, key, name, restored);
  }
  if (process.platform === 'win32') {
    const owner = spawnSync('whoami', [], { encoding: 'utf8' }).stdout.trim();
    if (spawnSync('icacls', [tmp, '/grant', owner + ':(OI)(CI)F']).status !== 0)
      throw Error('Private directory unavailable');
  }
  await mkdir(data, { mode: 0o700 });
  const pwfile = join(tmp, 'pw');
  await writeFile(pwfile, env.PGPASSWORD, { mode: 0o600, flag: 'wx' });
  pg('initdb', ['-D', data, '-U', 'drill', '-A', 'scram-sha-256', '--pwfile', pwfile, '-E', 'UTF8', '--locale=C']);
  pg('pg_ctl', [
    '-D',
    data,
    '-l',
    join(tmp, 'pg.log'),
    '-o',
    '-h 127.0.0.1 -p ' + env.PGPORT + ' -c shared_buffers=32MB -c max_connections=12',
    '-w',
    'start',
  ]);
  running = true;
  const tables = pg('pg_restore', ['--list', restored])
    .split('\n')
    .filter((x) => x.includes(' TABLE DATA ')).length;
  if (!tables) throw Error('Empty archive');
  pg('pg_restore', [
    '--single-transaction',
    '--exit-on-error',
    '--no-owner',
    '--no-acl',
    '--host',
    '127.0.0.1',
    '--port',
    env.PGPORT,
    '-U',
    'drill',
    '-d',
    'postgres',
    restored,
  ]);
  ssh('commit');
  const result = {
    completedAt: new Date().toISOString(),
    backupId: m.backupId,
    sourceAt: m.completedAt,
    sha256: m.sha256,
    tables,
    bytes: m.bytes,
    excludedTables: m.excludedTables,
    ms: Date.now() - start,
  };
  const receipt = slot ? 'engine-' + slot + '.json' : 'verified.json';
  await writeFile(receipt+'.tmp', JSON.stringify(result), { mode: 0o600 });
  await rename(receipt+'.tmp', receipt);
  console.log(JSON.stringify({ backupId: m.backupId, tables, ms: result.ms }));
} finally {
  if (running) pg('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop']);
  await rm(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 300 });
}
