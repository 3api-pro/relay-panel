// Online snapshot reconciliation for an isolated PostgreSQL restore, never a live writer.
// Compare all rows, including edits below a high-water mark and physical deletions.
import assert from 'node:assert/strict';

const quote = (s) => '"' + s.replaceAll('"', '""') + '"';
const catalog = async (client) =>
  (
    await client.query(`select n.nspname as ns, c.relname as name,
    array_agg(a.attname::text order by a.attnum) as cols,
    array_agg(format_type(a.atttypid,a.atttypmod) order by a.attnum) as types,
    bool_or(a.attgenerated<>'') generated,
    array_agg(a.attname::text order by a.attnum) filter(where a.attnum=any(i.indkey)) pk
    from pg_class c join pg_namespace n on n.oid=c.relnamespace
    join pg_attribute a on a.attrelid=c.oid and a.attnum>0 and not a.attisdropped
    left join pg_index i on i.indrelid=c.oid and i.indisprimary
    where c.relkind='r' and n.nspname in ('public','image_workbench')
    group by n.nspname,c.relname order by 1,2`)
  ).rows;

async function pinned(client, expected) {
  const {
    rows: [identity],
  } = await client.query(
    'select system_identifier::text as system,current_database() as name from pg_control_system()',
  );
  assert.deepEqual(identity, expected);
}

async function isolated(client) {
  const {
    rows: [r],
  } = await client.query(`select datconnlimit=0
    and not exists(select from pg_stat_activity where datid=d.oid and pid<>pg_backend_pid()
      and backend_type<>'autovacuum worker')
    and not exists(select from pg_prepared_xacts where database=d.datname)
    and not exists(select from pg_subscription where subdbid=d.oid)
    and not exists(select from pg_publication)
    and not exists(select from pg_replication_slots where datoid=d.oid)
    and not exists(select from pg_roles where rolcanlogin and rolname<>current_user)
    as safe from pg_database d where datname=current_database()`);
  assert.equal(r.safe, true, 'Requires isolated restore, connection limit zero and exclusive login');
}

async function reconcile(src, dst, t) {
  assert(!t.generated, 'Generated columns require explicit mapping');
  const table = quote(t.ns) + '.' + quote(t.name);
  const key =
    t.pk?.length === 1 && ['integer', 'bigint', 'smallint'].includes(t.types[t.cols.indexOf(t.pk[0])])
      ? quote(t.pk[0])
      : null;
  const bucket = key ? '(' + key + '::bigint / 4096)' : '(0::bigint)';
  const digest = async (c) =>
    (
      await c.query(`select ${bucket} k,count(*) n,
    encode(sha256(convert_to(string_agg(d.h,'' order by d.h collate "C"),'UTF8')),'hex') h
    from ${table} x cross join lateral (select encode(sha256(convert_to(x::text,'UTF8')),'hex') as h) d
    group by 1 order by 1`)
    ).rows;
  const source = await digest(src);
  const target = await digest(dst);
  const left = new Map(source.map((r) => [r.k, r.h]));
  const right = new Map(target.map((r) => [r.k, r.h]));
  const changed = [...new Set([...left.keys(), ...right.keys()])].filter((k) => left.get(k) !== right.get(k));
  if (!changed.length) return 0;
  const match = key ? ' where ' + bucket + ' = any($1::bigint[])' : '';
  const args = key ? [changed] : [];
  await dst.query('delete from ' + table + match, args);
  await src.query(
    'declare rp_rows no scroll cursor for select x::text as payload from ' + table + ' x' + match,
    args,
  );
  for (;;) {
    const { rows } = await src.query('fetch forward 256 from rp_rows');
    if (!rows.length) break;
    await dst.query(
      `insert into ${table} overriding system value
      select (v::${table}).* from unnest($1::text[]) as data(v)`,
      [rows.map((r) => r.payload)],
    );
  }
  await src.query('close rp_rows');
  assert.deepEqual(await digest(dst), source, 'Snapshot mismatch');
  return changed.length;
}

export async function refreshShadow(src, dst, source, target, skip = [], expectedTables) {
  assert.notDeepEqual(source, target);
  await src.query('begin isolation level repeatable read read only');
  try {
    await dst.query('begin');
    for (const c of [src, dst]) {
      await c.query(
        "set local timezone='UTC';set local datestyle='ISO, YMD';set local extra_float_digits=3;set local lock_timeout='1s';set local statement_timeout='120s';set local max_parallel_workers_per_gather=0;set local jit=off",
      );
    }
    await pinned(src, source);
    await pinned(dst, target);
    await isolated(dst);
    const tables = await catalog(src);
    assert(tables.length);
    assert.deepEqual(await catalog(dst), tables);
    const selected = tables.filter((t) => !skip.includes(t.ns + '.' + t.name));
    assert(selected.length);
    if (expectedTables !== undefined) {
      assert.equal(selected.length, expectedTables);
      assert.equal(tables.length - selected.length, skip.length);
    }
    await dst.query(
      'lock table ' +
        selected.map((t) => quote(t.ns) + '.' + quote(t.name)).join(',') +
        ' in share row exclusive mode nowait',
    );
    // Only on the fenced restore. Source reconciliation events are copied verbatim.
    await dst.query('set local session_replication_role=replica');
    let changed = 0;
    for (const t of selected) changed += await reconcile(src, dst, t);
    const sequences = async (c) =>
      (
        await c.query(`select schemaname,sequencename,increment_by,cycle
      from pg_sequences where schemaname in ('public','image_workbench') order by 1,2`)
      ).rows;
    const seq = await sequences(src);
    assert.deepEqual(seq, await sequences(dst));
    for (const s of seq) {
      assert(!s.cycle && BigInt(s.increment_by) > 0n);
      const id = quote(s.schemaname) + '.' + quote(s.sequencename);
      const state = async (c) => (await c.query('select last_value::text as n,is_called from ' + id)).rows[0];
      const a = await state(src),
        b = await state(dst);
      if (BigInt(a.n) > BigInt(b.n) || (a.n === b.n && a.is_called && !b.is_called))
        await dst.query('select setval($1::regclass,$2::bigint,$3)', [id, a.n, a.is_called]);
    }
    await dst.query('select pg_stat_clear_snapshot()');
    await isolated(dst);
    await dst.query('commit');
    return { checked: selected.length, skipped: tables.length - selected.length, changed };
  } catch (error) {
    await dst.query('rollback');
    throw error;
  } finally {
    await src.query('rollback');
  }
}
