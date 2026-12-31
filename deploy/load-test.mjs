import pg from 'pg';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { sync } from './replicate.mjs';
const conn = process.env.RP_LOAD_TEST_DB;
if (!conn || !['127.0.0.1', 'localhost'].includes(new URL(conn).hostname))
  throw Error('Local disposable PostgreSQL instance required');
const admin = new pg.Client({ connectionString: conn });
const databases = ['src', 'dst'].map((s) => 'rp_fixture_' + s + randomUUID().replaceAll('-', ''));
const created = [],
  clients = [];
try {
  await admin.connect();
  for (const db of databases) {
    await admin.query('create database ' + db + ' template template0');
    created.push(db);
    const url = new URL(conn);
    url.pathname = '/' + db;
    const c = new pg.Client({ connectionString: url.href });
    clients.push(c);
    await c.connect();
    await c.query('create table bills(id bigserial primary key,customer bigint,amount numeric(20,8),model text)');
  }
  const [a, b] = clients;
  await a.query(
    "insert into bills select i,i%5000,i::numeric/100000,'model-'||(i%20) from generate_series(1,1000000)i",
  );
  const run = async () => {
    const t = Date.now();
    const result = await sync(a, b, 'bills', true);
    console.log(
      JSON.stringify({ ...result, ms: Date.now() - t, rssMiB: Math.round(process.memoryUsage().rss / 1048576) }),
    );
    return result;
  };
  assert.equal((await run()).inserted, 1000000);
  await a.query('update bills set amount=amount+1 where id<=1000');
  await b.query('update bills set amount=42 where id=1');
  await a.query('delete from bills where id=1000000');
  const second = await run();
  assert.equal(second.updated, 999);
  assert.equal(second.transferred, 999);
  assert.equal(second.conflicts, 1);
  assert.equal(second.missing, 1);
  assert.equal(Number((await b.query('select amount from bills where id=1')).rows[0].amount), 42);
  const last=await run();
  assert.equal(last.updated, 0);
  assert.equal(last.transferred, 0);
} finally {
  for (const c of clients) await c.end();
  for (const db of created) await admin.query('drop database ' + db);
  await admin.end();
}
