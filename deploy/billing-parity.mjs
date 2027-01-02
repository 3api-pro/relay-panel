// Compare a common, bounded window of committed Sub2API usage. A matching
// window does not authorize promotion or imply that outstanding writes stopped.
import assert from 'node:assert/strict';

async function snapshot(db, identity) {
  await db.query('begin isolation level repeatable read read only');
  await db.query(
    "set local timezone='UTC'; set local lock_timeout='500ms'; set local statement_timeout='8s'; set local max_parallel_workers_per_gather=0; set local jit=off",
  );
  const {
    rows: [info],
  } = await db.query(`select current_database() as name,
    system_identifier::text as system, (select max(id)::text from public.usage_logs) as head
    from pg_control_system()`);
  assert.equal(info.system, identity.system);
  assert.equal(info.name, identity.name);
  assert(info.head && BigInt(info.head) > 0n, 'No billing evidence');
  return BigInt(info.head);
}

async function evidence(db, head, size) {
  const {
    rows: [row],
  } = await db.query(
    `with sample as materialized (
    select id,request_id,api_key_id,user_id,actual_cost,total_cost,created_at
    from public.usage_logs where id <= $1::bigint order by id desc limit $2
  ) select count(*)::int as records, min(id)::text as first,
    count(*) filter(where actual_cost>0)::int as paid,
    count(*) filter(where actual_cost is null or actual_cost::text in ('NaN','Infinity','-Infinity'))::int as invalid,
    count(*) filter(where nullif(btrim(request_id),'') is null or api_key_id is null)::int as missing,
    (count(*)-count(distinct (api_key_id,request_id)))::int as duplicates,
    sum(actual_cost)::text as billed,
    encode(sha256(convert_to(string_agg(row_to_json(sample)::text, E'\\n' order by id),'UTF8')),'hex') as digest
    from sample`,
    [head.toString(), size],
  );
  return row;
}

export async function compareUsage(primary, replica, source, target, size = 10000) {
  assert(Number.isInteger(size) && size > 0 && size <= 10000);
  assert.notEqual(source.system, target.system);
  assert.equal(source.name, target.name);
  assert.notEqual(primary, replica);
  try {
    const low = await snapshot(replica, target);
    try {
      const high = await snapshot(primary, source);
      assert(low <= high, 'Unexpected replica head');
      const a = await evidence(primary, low, size),
        b = await evidence(replica, low, size);
      assert(a.records > 0 && a.digest && a.billed !== null, 'No overlapping usage');
      assert.deepEqual(a, b, 'Billing window diverged');
      assert.equal(a.invalid, 0, 'Invalid cost');
      const {
        rows: [{ pending }],
      } = await primary.query('select count(*)::text as pending from public.usage_logs where id>$1::bigint', [
        low.toString(),
      ]);
      return {
        ...a,
        through: low.toString(),
        primaryHead: high.toString(),
        pending,
        caughtUp: pending === '0' && high === low,
        identitiesComplete: a.missing === 0 && a.duplicates === 0,
      };
    } finally {
      await primary.query('rollback');
    }
  } finally {
    await replica.query('rollback');
  }
}
