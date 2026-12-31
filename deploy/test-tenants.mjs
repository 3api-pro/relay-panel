import { createServer } from 'node:http';
import { encryptSecret } from '../packages/orchestrator/dist/secrets.js';
import { optimize } from './tenant-index.mjs';
import pg from 'pg';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { makeDb, runMigrations } from '../packages/orchestrator/dist/db/client.js';
import { createSession } from '../packages/orchestrator/dist/auth/sessions.js';
const url = new URL(process.env.RP_LOAD_TEST_DB);
assert.equal(url.hostname, '127.0.0.1');
const admin = new pg.Client({ connectionString: url.href });
const name = 'rp_test_' + randomBytes(10).toString('hex');
const key = randomBytes(32).toString('hex'),
  ports = [17831, 17832],
  children = [],
  sessions = [];
let db,
  created = false;
const fixture = createServer((req, res) => {
  req.resume();
  const path = req.url.split('?')[0];
  const data =
    path === '/api/user/login'
      ? { id: 1, role: 100 }
      : path === '/api/channel/'
        ? [{ id: 1, name: 'fixture', models: 'test', type: 1, status: 1, base_url: 'http://127.0.0.1' }]
        : path === '/api/data/'
          ? [{ model_name: 'test', count: 1, quota: 500, token_used: 20 }]
          : [];
  res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'session=test' });
  res.end(JSON.stringify({ success: true, data }));
});
async function ready(port) {
  try {
    const r = await fetch('http://127.0.0.1:' + port + '/readyz', {
      signal: AbortSignal.timeout(700),
    });
    await r.text();
    return r.ok;
  } catch {
    return false;
  }
}
async function awaitReady(port) {
  for (let n = 0; n < 80; n++) {
    if (await ready(port)) return;
    await wait(250);
  }
  throw Error('Standby timeout');
}
async function check(port, id) {
  const start = performance.now();
  const res = await fetch('http://127.0.0.1:' + port + '/api/onboarding', {
    headers: { cookie: 'rp_session=' + sessions[id] },
    signal: AbortSignal.timeout(10000),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.connectedSites, (id % 32) + 1);
  assert.equal(data.readonlySites, Math.floor(((id % 32) + 1) / 2));
  for (const route of [
    '/api/auth/me',
    '/api/jobs?limit=5',
    '/api/finance/summary',
    '/api/sites/fixture-' + (id + 1) + '-1/channels',
  ]) {
    const response = await fetch('http://127.0.0.1:' + port + route, {
      headers: { cookie: 'rp_session=' + sessions[id] },
      signal: AbortSignal.timeout(10000),
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    if (route.endsWith('/me')) assert.equal(body.email, 'tenant' + (id + 1) + '@example.org');
    else if (route.endsWith('/summary')) {
      assert.equal(body.trend.length, 7);
      assert.equal(body.rows.length, (id % 32) + 1);
      assert.equal(body.totals.coverage.availableSites, 1);
      assert.ok(body.rows.every((row) => row.slug.startsWith('fixture-' + (id + 1) + '-')));
    } else if (route.endsWith('/channels')) {
      assert.equal(body.channels[0].name, 'fixture');
    } else assert.deepEqual(body.jobs, []);
  }
  return performance.now() - start;
}
try {
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const fixtureUrl = 'http://127.0.0.1:' + fixture.address().port;
  await admin.connect();
  await admin.query('create database ' + name + ' template template0');
  created = true;
  url.pathname = '/' + name;
  db = await makeDb(url.href);
  await runMigrations(db);
  await db.query("insert into credentials(ref,kind,ciphertext) values('enc:fixture','admin-password',$1)", [
    encryptSecret(
      JSON.stringify({ adminUsername: 'fixture', adminPassword: randomBytes(16).toString('hex') }),
      key,
    ),
  ]);
  for (let n = 1; n <= 10000; n++) {
    const [{ id }] = await db.query("insert into operators(email,role) values($1,'operator') returning id", [
      'tenant' + n + '@example.org',
    ]);
    await db.query(
      `insert into sites(operator_id,slug,label,engine,version,host_port,managed,base_url,readonly,credential_ref)
 select $1::int,'fixture-'||$1::int||'-'||i,'fixture','newapi','test',0,'external',$3::text,i%2=0,case when i=1 then 'enc:fixture' else '' end from generate_series(1,$2::int) i`,
      [id, ((n - 1) % 32) + 1, fixtureUrl],
    );
    sessions.push((await createSession(db, id, 1)).token);
  }
  await optimize(db);
  await db.exec('analyze sites');
  const plan = await db.query(
    "explain select count(*) from sites where operator_id=100 and status<>'destroyed'",
  );
  assert.ok(JSON.stringify(plan).includes('relay_sites_owner_status'));
  await db.close();
  db = null;
  async function launch(port) {
    assert.equal(await ready(port), false);
    const child = spawn(process.execPath, ['dist/index.js'], {
      cwd: 'packages/orchestrator',
      stdio: ['ignore', 'ignore', 'inherit'],
      env: {
        PATH: process.env.PATH,
        PORT: String(port),
        RP_HA: '1',
        RP_DB: url.href,
        RP_SECRET_KEY: key,
        RP_LOCAL_PROVISION_ENABLED: '0',
        RP_MONITOR_INTERVAL_MS: '0',
      },
    });
    children.push(child);
    if (children.length === 1) await awaitReady(port);
  }
  for (const port of ports) await launch(port);
  const times = [],
    start = performance.now();
  async function sweep(port, rounds) {
    let next = 0;
    await Promise.all(
      Array.from({ length: 100 }, async () => {
        while (next < sessions.length * rounds) {
          const index = next++ % sessions.length;
          const ms = await check(port, index);
          if (port === ports[0]) times.push(ms);
        }
      }),
    );
  }
  await sweep(ports[0], 2);
  assert.equal(times.length, 20000);
  times.sort((a, b) => a - b);
  const p95 = Math.round(times[Math.floor(times.length * 0.95)]);
  console.log({
    requests: times.length * 5,
    tenants: sessions.length,
    p95,
    rps: Math.round((times.length * 5000) / (performance.now() - start)),
  });
  assert.ok(p95 < 3000);
  assert.equal(await ready(ports[1]), false);
  const fail = performance.now();
  children[0].kill('SIGKILL');
  await awaitReady(ports[1]);
  await sweep(ports[1], 1);
  await launch(ports[0]);
  assert.equal(await ready(ports[0]), false);
  children[1].kill('SIGTERM');
  await awaitReady(ports[0]);
  await sweep(ports[0], 1);
  console.log('Sessions after takeover and failback OK', Math.round(performance.now() - fail), 'ms');
} finally {
  for (const child of children)
    if (child.exitCode === null && child.signalCode === null) {
      const exit = once(child, 'exit');
      child.kill('SIGKILL');
      await exit;
    }
  await db?.close();
  if (created) await admin.query('drop database ' + name + ' with (force)');
  fixture.close();
  await admin.end();
}
