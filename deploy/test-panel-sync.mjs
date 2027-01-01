import assert from 'node:assert/strict';
import pg from 'pg';
import { randomBytes } from 'node:crypto';
import { synchronize } from './panel-sync.mjs';
const u = new URL(process.env.RP_LOAD_TEST_DB);
assert.equal(u.hostname, '127.0.0.1');
const admin = new pg.Client({ connectionString: u.href }),
  clients = [],
  created = [];
await admin.connect();
try {
  for (let i = 0; i < 2; i++) {
    const name = 'rp_sync_' + randomBytes(8).toString('hex');
    await admin.query('create database ' + name + ' template template0');
    created.push(name);
    u.pathname = '/' + name;
    const db = new pg.Client({ connectionString: u.href });
    await db.connect();
    clients.push(db);
    await db.query(
      "create table customer_snapshots(id integer primary key);insert into customer_snapshots values(1);create table ledger(id serial primary key,amount numeric(25,8),payload jsonb);insert into ledger(amount,payload) values(1,'{}')",
    );
  }
  const [a, b] = clients;
  for (const c of clients)
    await c.query(
      'create table history(id integer primary key, amount numeric);insert into history select i,i from generate_series(1,50001) i',
    );
  await a.query('update history set amount=1.234 where id=7;insert into history values(60003,4)');
  await a.query(
    'update ledger set amount=9876543210987654.12345678;insert into ledger(amount) values (0.01)',
  );
  assert.equal((await synchronize(a, b)).changes.length, 2);
  await assert.rejects(synchronize(a, b, { apply: true }), /offline/);
  await assert.rejects(synchronize(a, b, { apply: true, quiesce: async () => {} }), /offline/);
  await synchronize(a, b, {
    apply: true,
    quiesce: async () => {
      const writer = new pg.Client({ connectionString: new URL('/' + created[0], u).href });
      await writer.connect();
      try {
        await writer.query("set lock_timeout='100ms'");
        await assert.rejects(writer.query('insert into customer_snapshots values(2)'), /lock timeout/);
        await writer.query('update ledger set amount=4 where id=2');
      } finally {
        await writer.end();
      }
      await admin.query('alter database ' + created[0] + ' allow_connections false');
    },
  });
  assert.equal((await b.query('select amount from ledger where id=2')).rows[0].amount, '4.00000000');
  assert.equal((await synchronize(a, b, { apply: true })).changes.length, 0);
  assert.equal(
    (await b.query('select amount from ledger where id=1')).rows[0].amount,
    '9876543210987654.12345678',
  );
  assert.equal((await b.query('insert into ledger(amount) values(3) returning id')).rows[0].id, 3);
  await assert.rejects(synchronize(a, b, { apply: true }), /target-only/);
  console.log('Fence, precise transfer, replay and divergence checks OK');
} finally {
  for (const c of clients) await c.end();
  for (const n of created) await admin.query('drop database ' + n + ' with (force)');
  await admin.end();
}
