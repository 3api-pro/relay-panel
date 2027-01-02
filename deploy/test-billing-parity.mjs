import pg from 'pg';
import assert from 'node:assert/strict';
import { compareUsage } from './billing-parity.mjs';
const url = new URL(process.env.RP_LOAD_TEST_DB);
assert.equal(url.hostname, '127.0.0.1');
const dbs = [];
try {
  for (const system of ['1', '2']) {
    const c = new pg.Client({ connectionString: url.href });
    await c.connect();
    dbs.push(c);
    const query = c.query.bind(c);
    await query(
      'create temporary table fixture_usage(id bigint primary key,request_id text,api_key_id bigint,user_id bigint,actual_cost numeric,total_cost numeric,created_at timestamptz)',
    );
    c.query = (sql, params) =>
      sql.includes('pg_control_system()')
        ? query("select 'fixture' as name,$1::text as system,max(id)::text as head from fixture_usage", [
            system,
          ])
        : query(sql.replaceAll('public.usage_logs', 'pg_temp.fixture_usage'), params);
  }
  const [a, b] = dbs;
  const run = () => compareUsage(a, b, { name: 'fixture', system: '1' }, { name: 'fixture', system: '2' });
  await assert.rejects(run(), /No billing evidence/);
  for (const c of dbs)
    await c.query(
      "insert into fixture_usage values(9007199254740993,'a',1,1,0.123456789123456789,2,'2026-01-01Z')",
    );
  assert.equal((await run()).billed, '0.123456789123456789');
  await a.query("insert into fixture_usage values(9007199254740999,'b',1,1,1,2,'2026-01-02Z')");
  assert.equal((await run()).pending, '1');
  await b.query('update fixture_usage set user_id=2');
  await assert.rejects(run(), /diverged/);
  await b.query('update fixture_usage set user_id=1, actual_cost=actual_cost+0.000000000000000001');
  await assert.rejects(run(), /diverged/);
  await b.query('update fixture_usage set actual_cost=0.123456789123456789');
  for (const c of dbs)
    await c.query("insert into fixture_usage values(9007199254740994,'a',1,1,1,2,'2026-01-03Z')");
  assert.equal((await run()).identitiesComplete, false);
  await b.query('update fixture_usage set id=9007199254741000 where id=9007199254740994');
  await assert.rejects(run(), /Unexpected replica head/);
  console.log('Billing precision, owner, lag and duplicate checks PASS');
} finally {
  for (const c of dbs) await c.end();
}
