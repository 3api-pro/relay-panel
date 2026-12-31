// Only for an ephemeral, dedicated local PostgreSQL cluster.
import assert from 'node:assert/strict';
import { wal } from './wal.mjs';
import pg from 'pg';
const url = new URL(process.env.RP_LOAD_TEST_DB);
assert.equal(url.hostname, '127.0.0.1');
const root = new pg.Client({ connectionString: url.href });
await root.connect();
const clients = [],
  created = [];
try {
  for (const db of ['publisher', 'receiver']) {
    await root.query('create database ' + db);
    created.push(db);
    url.pathname = '/' + db;
    const c = new pg.Client({ connectionString: url.href });
    clients.push(c);
    await c.connect();
    await c.query('create table bills(id bigint primary key,amount numeric(18,6))');
  }
  const [a, b] = clients;
  const run = (action) => wal(a, b, 'fixture', action, ['bills'], 'fixture');
  async function wait(f) {
    for (let i = 0; i < 120; i++) {
      if (await f()) return;
      await new Promise((r) => setTimeout(r, 250));
    }
    throw Error('Timeout');
  }
  await a.query('insert into bills values(1,1),(2,2)');
  try {
    console.log(await run('check'));
    await run('start');
    await wait(async () => (await run('status')).ready);
    console.log(await run('status'));
    await run('pause');
    await wait(async () => !(await run('status')).active);
    await a.query(
      'begin;insert into bills values(3,3);update bills set amount=11 where id=1;delete from bills where id=2;commit',
    );
    assert.equal((await b.query('select sum(amount)::int as n from bills')).rows[0].n, 3);
    await run('resume');
    await wait(async () => (await b.query('select sum(amount)::int as n from bills')).rows[0].n === 14);
    console.log('I/U/D and resume PASS');
    await b.query('insert into bills values(4,99)');
    await a.query('insert into bills values(4,4)');
    await wait(async () => !(await run('status')).enabled);
    assert.equal((await b.query('select amount::int as n from bills where id=4')).rows[0].n, 99);
    await wait(async () => !(await run('status')).active);
    console.log('conflict disabled', await run('detach'));
  } catch (e) {
    console.error(e.code, e.message.slice(0, 140), await run('status'));
    process.exitCode = 1;
  }
} finally {
  await Promise.all(clients.map((c) => c.end()));
  try {
    if (!process.exitCode) for (const db of created) await root.query('drop database ' + db);
  } finally {
    await root.end();
  }
}
