import pg from 'pg';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { refreshShadow } from './upstream-shadow.mjs';

const u = new URL(process.env.RP_LOAD_TEST_DB);
assert.equal(u.hostname, '127.0.0.1');
const admin = new pg.Client({ connectionString: u.href });
await admin.connect();
const peers = [],
  names = [];
try {
  const system = (await admin.query('select system_identifier::text as id from pg_control_system()')).rows[0]
    .id;
  for (let i = 0; i < 2; i++) {
    const name = 'test_shadow_' + randomBytes(8).toString('hex');
    await admin.query('create database ' + name);
    names.push(name);
    u.pathname = '/' + name;
    const db = new pg.Client({ connectionString: u.href });
    await db.connect();
    peers.push(db);
    await db.query(`create table bills(id bigint primary key, amount numeric(30,9), t text, evidence bytea);
      create table events(k bigint);create sequence watermark;
      create function capture() returns trigger language plpgsql as $$begin insert into events values(new.id);return new;end$$;
      create trigger billing after insert on bills for each row execute function capture();
      create table pairs(k text,n int,primary key(k,n));`);
  }
  const [a, b] = peers;
  const run = (expected) => refreshShadow(a, b, ...names.map((name) => ({ system, name })), [], expected);
  await assert.rejects(run(), /isolated/);
  await admin.query('alter database ' + names[1] + ' connection limit 0');
  await a.query('insert into bills values(1,123456789012345678.123456789,$1,$2),(9999,2,null,null)', [
    'a,"b\\c',
    Buffer.from([0, 255]),
  ]);
  await a.query("insert into pairs values('p',2),('p',1)");
  await assert.rejects(run(2));
  assert.equal((await b.query('select * from bills')).rowCount, 0);
  await a.query("select setval('watermark',9007199254740993)");
  assert.equal((await run()).changed, 4);
  assert.equal((await b.query("select nextval('watermark') as n")).rows[0].n, '9007199254740994');
  assert.equal((await run()).changed, 0);
  await a.query('update bills set amount=5 where id=1;delete from bills where id=9999;delete from pairs');
  assert.equal((await run()).changed, 3);
  assert.equal((await b.query('select * from events')).rowCount, 2);
  assert.equal((await b.query('select * from bills')).rowCount, 1);
  console.log('Isolated shadow, deletes, replay and billing evidence PASS');
} finally {
  for (const c of peers) await c.end();
  for (const name of names) await admin.query('drop database ' + name);
  await admin.end();
}
