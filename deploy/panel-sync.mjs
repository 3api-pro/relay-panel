// Source must already be fenced against new sessions. Leave both services stopped until acceptance.
import assert from 'node:assert/strict';
const quoted = (name) => '"' + name.replaceAll('"', '""') + '"';
const tables = async (db) =>
  (
    await db.query(`select c.relname as name,
  array_agg(a.attname::text order by a.attnum) cols,
  array_agg(format_type(a.atttypid,a.atttypmod) order by a.attnum) types,
  array_agg(a.attname::text order by a.attnum) filter(where a.attnum=any(i.indkey)) pk
  from pg_class c join pg_attribute a on a.attrelid=c.oid and a.attnum>0 and not a.attisdropped
  left join pg_index i on i.indrelid=c.oid and i.indisprimary
  where c.relkind='r' and c.relnamespace='public'::regnamespace
  and c.relname not in ('ops_backup_remove_55ai_20260824_credentials','ops_backup_remove_suppliers_20260824_credentials','ops_backup_remove_ma_20261006_credentials')
  group by c.relname order by c.relname collate "C"`)
  ).rows;
async function fingerprint(db, t) {
  const result = await db.query(
    `select count(*) as n,encode(sha256(convert_to(coalesce(string_agg(encode(sha256(convert_to(to_jsonb(x)::text,'UTF8')),'hex'),'' order by ${t.pk.map(quoted)}),''),'UTF8')),'hex') as digest from public.${quoted(t.name)} x`,
  );
  return result.rows[0];
}
async function fence(db) {
  await db.query('select pg_stat_clear_snapshot()');
  const {
    rows: [r],
  } =
    await db.query(`select not datallowconn and not exists(select 1 from pg_prepared_xacts where database=current_database()) as fenced,
    (select count(*) from pg_stat_activity where datname=current_database() and backend_type='client backend' and pid<>pg_backend_pid()) as other
    from pg_database where datname=current_database()`);
  assert.ok(r.fenced && r.other === '0', 'Source must be offline');
}
// Reconcile integer-keyed history in bounded ranges, including edits below the high-water mark.
async function changedRanges(src, dst, table) {
  const blocks = async (db) =>
    (
      await db.query(`select id / 10000 as bucket,
    encode(sha256(convert_to(string_agg(encode(sha256(convert_to(to_jsonb(x)::text,'UTF8')),'hex'),'' order by id),'UTF8')),'hex') as digest
    from ${table} x group by 1`)
    ).rows;
  const [a, b] = await Promise.all([blocks(src), blocks(dst)]);
  const target = new Map(b.map((r) => [r.bucket, r.digest]));
  const ranges = [];
  for (const r of a) {
    if (target.get(r.bucket) !== r.digest) ranges.push(r.bucket);
    target.delete(r.bucket);
  }
  assert.equal(target.size, 0, 'Unexpected target-only ranges');
  return ranges;
}
export async function synchronize(src, dst, { apply = false, quiesce } = {}) {
  const changes = [];
  assert.ok(!quiesce || (apply && typeof quiesce === 'function'));
  // Read committed sees writes completed during preflight. Hold both snapshot tables
  // locked until commit so verified rows cannot change during the handoff.
  await src.query(
    quiesce ? 'begin isolation level read committed' : 'begin isolation level repeatable read read only',
  );
  try {
    if (apply && !quiesce) await fence(src);
    await dst.query('begin isolation level serializable');
    for (const c of [src, dst])
      await c.query(
        "set local timezone='UTC';set local extra_float_digits=3;set local lock_timeout='2s';set local statement_timeout='120s'",
      );
    const schema = await tables(src);
    assert.ok(schema.length > 0 && schema.every((t) => t.pk?.length));
    assert.deepEqual(await tables(dst), schema);
    if (apply)
      await dst.query(
        'lock table ' +
          schema.map((t) => 'public.' + quoted(t.name)).join(',') +
          ' in share row exclusive mode nowait',
      );
    const pinned = new Map();
    if (quiesce) {
      const t = schema.find((x) => x.name === 'customer_snapshots');
      if (t) {
        await src.query('lock table public.customer_snapshots in share mode nowait');
        const [left, right] = await Promise.all([fingerprint(src, t), fingerprint(dst, t)]);
        assert.deepEqual(left, right, 'Preload customer snapshots before cutover');
        pinned.set(t.name, left);
      }
      await quiesce();
      await fence(src);
      assert.deepEqual(await tables(src), schema);
    }
    const manifest = [];
    for (const t of schema) {
      const [a, b] = pinned.has(t.name)
        ? [pinned.get(t.name), pinned.get(t.name)]
        : await Promise.all([fingerprint(src, t), fingerprint(dst, t)]);
      manifest.push([t.name, a.n, a.digest]);
      if (a.digest === b.digest && a.n === b.n) continue;
      changes.push({ table: t.name, from: b.n, to: a.n });
      if (!apply) continue;
      const large = Math.max(+a.n, +b.n) > 50000;
      const table = 'public.' + quoted(t.name),
        tmp = quoted('delta_' + t.name),
        cols = t.cols.map(quoted).join(',');
      const fields = t.cols.filter((k) => !t.pk.includes(k)).map((k) => quoted(k) + '=excluded.' + quoted(k));
      const keys = t.pk.map((k) => quoted(k)).join(',');
      if (large)
        assert.ok(
          t.pk.length === 1 && t.pk[0] === 'id' && t.types[t.cols.indexOf('id')] === 'integer',
          'Unsupported large primary key',
        );
      const ranges = large ? await changedRanges(src, dst, table) : [null];
      for (const bucket of ranges) {
        const filter = bucket === null ? '' : ' where id / 10000 = $1';
        const params = bucket === null ? [] : [bucket];
        const { rows } = await src.query(
          'select row_to_json(x)::text as record from ' + table + ' x' + filter,
          params,
        );
        await dst.query('create temp table ' + tmp + ' (like ' + table + ') on commit drop');
        for (let offset = 0; offset < rows.length; offset += 500) {
          const batch =
            '[' +
            rows
              .slice(offset, offset + 500)
              .map((r) => r.record)
              .join(',') +
            ']';
          await dst.query(
            'insert into ' + tmp + ' select * from json_populate_recordset(null::' + table + ',$1::json)',
            [batch],
          );
        }
        await dst.query(
          `insert into ${table} as old (${cols}) select ${cols} from ${tmp} where true on conflict (${keys}) do ${fields.length ? 'update set ' + fields.join(',') + ' where to_jsonb(old) is distinct from to_jsonb(excluded)' : 'nothing'}`,
        );
        if (large) {
          await dst.query('drop table ' + tmp);
          continue; // Final whole-table digest rejects any target-only keys.
        }
        const extra = await dst.query(
          `select count(*) n from ${table} a where not exists(select 1 from ${tmp} b where ${t.pk.map((k) => 'a.' + quoted(k) + '=b.' + quoted(k)).join(' and ')})`,
        );
        if (extra.rows[0].n !== '0') {
          assert.ok(
            ['sessions', 'auth_attempts', 'auth_tokens'].includes(t.name),
            'Unexpected target-only records in ' + t.name,
          );
          await dst.query(
            `delete from ${table} a where not exists(select 1 from ${tmp} b where ${t.pk.map((k) => 'a.' + quoted(k) + '=b.' + quoted(k)).join(' and ')})`,
          );
        }
      }
      assert.deepEqual(await fingerprint(dst, t), a);
    }
    if (apply) {
      const seq = async (c) =>
        (
          await c.query(
            'select sequencename from pg_sequences where schemaname=\'public\' order by sequencename collate "C"',
          )
        ).rows;
      const names = await seq(src);
      assert.deepEqual(await seq(dst), names);
      for (const { sequencename } of names) {
        const name = 'public.' + quoted(sequencename);
        const {
          rows: [v],
        } = await src.query('select last_value::text n,is_called from ' + name);
        // A retired writer may have reserved IDs that never became rows. Never reuse them.
        const { rows: [old] } = await dst.query('select last_value::text n,is_called from ' + name);
        if (BigInt(old.n) < BigInt(v.n) || (old.n === v.n && !old.is_called && v.is_called)) {
          await dst.query('select setval($1::regclass,$2::bigint,$3)', [name, v.n, v.is_called]);
        }
      }
      await fence(src);
    }
    await dst.query(apply ? 'commit' : 'rollback');
    return { changes, manifest };
  } catch (e) {
    await dst.query('rollback');
    throw e;
  } finally {
    await src.query('rollback');
  }
}
