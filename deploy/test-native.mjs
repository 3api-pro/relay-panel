import { importArchive } from './native-import.mjs';
import assert from 'node:assert/strict';
import pg from 'pg';
import { randomBytes } from 'node:crypto';
const url = new URL(process.env.RP_LOAD_TEST_DB);
assert.equal(url.hostname, '127.0.0.1');
const admin = new pg.Client({ connectionString: url.href });
const name = 'rp_import_' + randomBytes(10).toString('hex');
await admin.connect();
await admin.query('create database ' + name + ' template template0');
url.pathname = '/' + name;
const db = new pg.Client({ connectionString: url.href });
try {
  await db.connect();
  await db.query(`create table users(id bigint primary key,email text,role text,deleted_at timestamp);
 insert into users values(1,'fixture@example.org','user',null);
 create table groups(id bigint primary key,deleted_at timestamp,status text,subscription_type text);
 insert into groups values(5,null,'active','subscription');
 create table api_keys(id serial primary key,user_id bigint,key varchar(128) unique,name varchar(100),status text);
 create table user_subscriptions(id serial primary key,user_id bigint,group_id bigint,starts_at timestamptz,expires_at timestamptz,status text,notes text,unique(user_id,group_id));
 create table payment_orders(id serial primary key,user_id bigint,amount numeric(15,2),pay_amount numeric(15,2),status text,order_type text,payment_type text,out_trade_no text unique,created_at timestamptz,expires_at timestamptz,paid_at timestamptz,completed_at timestamptz)`);
  const user_ref = 'newapi:users:1',
    plan_ref = 'newapi:plans:1';
  const pack = {
    target: 'sub2api',
    users: [{ source_ref: user_ref, email: 'fixture@example.org' }],
    mapped: { [user_ref]: 1 },
    plans: [{ source_ref: plan_ref }],
    tokens: [
      { source_ref: 'newapi:tokens:1', user_ref, enabled: false, credential: 'reissue', name: 'test' },
    ],
    subscriptions: [
      { source_ref: 'newapi:subscriptions:1', user_ref, plan_ref, start: 1, end: 2, status: 'expired' },
    ],
    bills: [
      {
        source_ref: 'newapi:bills:1',
        user_ref,
        amount: '1.02',
        status: 'paid',
        currency: 'USD',
        created_at: 1,
      },
    ],
  };
  const bindings = {
    source: 'sample',
    groups: { [plan_ref]: 5 },
    payments: {
      'newapi:bills:1': { type: 'balance', paidAmount: '1.02', expires: 3, paid: 2, completed: 2 },
    },
  };
  const dry = await importArchive(db, pack, bindings);
  assert.equal((await db.query('select * from api_keys')).rowCount, 0);
  await assert.rejects(importArchive(db, pack, bindings, 'bad'));
  await assert.rejects(
    importArchive(db, { ...pack, bills: [{ ...pack.bills[0], amount: '1.023' }] }, bindings),
  );
  const result = await importArchive(db, pack, bindings, dry.receipt);
  assert.deepEqual(result.counts, { tokens: 1, subscriptions: 1, bills: 1 });
  await assert.rejects(importArchive(db, pack, bindings, dry.receipt));
  assert.equal((await db.query('select * from payment_orders')).rowCount, 1);
  console.log('Native import, rollback and duplicate guards OK');
} finally {
  await db.end();
  await admin.query('drop database ' + name + ' with (force)');
  await admin.end();
}
