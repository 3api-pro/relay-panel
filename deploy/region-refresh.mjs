import { spawn } from 'node:child_process';
import { Duplex } from 'node:stream';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { compareUsage } from './billing-parity.mjs';
import { refreshShadow } from './upstream-shadow.mjs';

// Each leg must cover the same databases and tables. Never treat a stale or
// partially written receipt as permission to advance the remote restore.
export function verifyReceipt(proof, databases, now) {
  assert.equal(proof.ok, true);
  assert(
    Number.isSafeInteger(proof.time) &&
      now >= proof.time &&
      now - proof.time < 5400000,
  );
  assert(
    databases.length &&
      new Set(databases.map((d) => d.name)).size === databases.length,
  );
  assert.equal(proof.checks.length, databases.length);
  for (const db of databases) {
    const r = proof.checks.find((c) => c.name === db.name);
    assert(Number.isSafeInteger(db.tables) && db.tables > 0);
    assert.equal(r?.checked, db.tables);
    assert.equal(r.skipped, db.skip.length);
  }
}

async function transfer(config, db) {
  const { host, key, knownHosts, ssh = 'ssh', source, target } = config;
  assert(/^[a-zA-Z0-9_.-]+@[a-zA-Z0-9_.-]+$/.test(host));
  assert(source.system !== target.system);
  const child = spawn(
    ssh,
    [
      '-T',
      '-F',
      'none',
      '-i',
      key,
      '-o',
      'IdentitiesOnly=yes',
      '-o',
      'BatchMode=yes',
      '-o',
      'StrictHostKeyChecking=yes',
      '-o',
      'UserKnownHostsFile=' + knownHosts,
      '-o',
      'ConnectTimeout=22',
      '-o',
      'ServerAliveInterval=20',
      '-o',
      'ServerAliveCountMax=3',
      host,
    ],
    { stdio: ['pipe', 'pipe', 'ignore'] },
  );
  const stream = Duplex.from({ readable: child.stdout, writable: child.stdin });
  child.on('error', (e) => stream.destroy(e));
  stream.connect = () => setImmediate(() => stream.emit('connect'));
  stream.setNoDelay = () => {};
  const base = { database: db.name, connectionTimeoutMillis: 35000 };
  const local = new pg.Client({
    ...base,
    host: '127.0.0.1',
    port: source.port,
    user: source.user,
    password: fs.readFileSync(source.passwordFile, 'utf8').trim(),
    options: '-c default_transaction_read_only=on',
  });
  const remote = new pg.Client({ ...base, user: target.user, stream });
  const stop = () => {
    child.kill();
  };
  for (const client of [local, remote]) client.on('error', stop);
  try {
    await remote.connect();
    await local.connect();
    await remote.query("set idle_in_transaction_session_timeout='240s'");
    assert.equal(
      (
        await local.query(
          'select datconnlimit from pg_database where datname=current_database()',
        )
      ).rows[0].datconnlimit,
      0,
    );
    const result = await refreshShadow(
      local,
      remote,
      { system: source.system, name: db.name },
      { system: target.system, name: db.name },
      db.skip,
      db.tables,
    );
    if (db.verifyUsage === true) {
      const evidence = await compareUsage(
        local,
        remote,
        { system: source.system, name: db.name },
        { system: target.system, name: db.name },
      );
      assert(
        evidence.caughtUp && evidence.identitiesComplete,
        'Incomplete billing window',
      );
      result.usage = {
        records: evidence.records,
        through: evidence.through,
        paid: evidence.paid,
      };
    }
    return result;
  } finally {
    stop();
    await Promise.allSettled([remote.end(), local.end()]);
  }
}

// A disconnected commit may already be durable. Always recompare the full site
// against the original immutable source, never replay individual writes.
export async function retrySite(
  attemptSite,
  validate,
  delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
) {
  for (let attempt = 1; ; attempt++) {
    validate();
    try {
      return await attemptSite();
    } catch (e) {
      const network =
        [
          'ECONNRESET',
          'ETIMEDOUT',
          'EPIPE',
          '08001',
          '08006',
          'ERR_STREAM_PREMATURE_CLOSE',
        ].includes(e.code) ||
        (!e.code &&
          /^(Connection terminated|Connection timeout|timeout expired|read ECONNRESET|stream ended|socket hang up)/i.test(
            e.message,
          ));
      if (!network || attempt >= 3) throw e;
      await delay(60000 * attempt);
    }
  }
}

async function run(config) {
  const read = () => JSON.parse(fs.readFileSync(config.receipt, 'utf8'));
  const proof = read(),
    started = Date.now(),
    checked = [];
  verifyReceipt(proof, config.databases, started);
  for (const db of config.databases) {
    const result = await retrySite(
      () => transfer(config, db),
      () => {
        assert.deepEqual(read(), proof);
        verifyReceipt(proof, config.databases, Date.now());
      },
    );
    checked.push({ name: db.name, ...result });
    console.log(new Date().toISOString(), db.name, result);
  }
  assert.deepEqual(read(), proof);
  const finished = Date.now();
  verifyReceipt(proof, config.databases, finished);
  fs.writeFileSync(
    config.output + '.tmp',
    JSON.stringify({ started, finished, sourceTime: proof.time, checked }),
    { mode: 0o600 },
  );
  fs.renameSync(config.output + '.tmp', config.output);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  setTimeout(() => process.exit(124), 35 * 60000).unref();
  try {
    await run(JSON.parse(fs.readFileSync(process.argv[2], 'utf8')));
  } catch (e) {
    console.error(new Date().toISOString(), e.code ?? e.name, e.routine ?? '');
    process.exitCode = 1;
  }
}
