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
  const {
    rows: [r],
  } = await db.query(`select not datallowconn as fenced,
    (select count(*) from pg_stat_activity where datname=current_database() and backend_type='client backend' and pid<>pg_backend_pid()) as other
    from pg_database where datname=current_database()`);
  assert.ok(r.fenced && r.other === '0', 'Source must be offline');
}
export async function synchronize(src, dst, { apply = false } = {}) {
  const changes = [];
  await src.query('begin isolation level repeatable read read only');
  try {
    if (apply) await fence(src);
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
    const manifest = [];
    for (const t of schema) {
      const [a, b] = await Promise.all([fingerprint(src, t), fingerprint(dst, t)]);
      manifest.push([t.name, a.n, a.digest]);
      if (a.digest === b.digest && a.n === b.n) continue;
      changes.push({ table: t.name, from: b.n, to: a.n });
      if (!apply) continue;
      assert.ok(Math.max(+a.n, +b.n) <= 50000, 'Large table drift requires separate online copy');
      const table = 'public.' + quoted(t.name),
        tmp = quoted('delta_' + t.name),
        cols = t.cols.map(quoted).join(',');
      const fields = t.cols.filter((k) => !t.pk.includes(k)).map((k) => quoted(k) + '=excluded.' + quoted(k));
      const keys = t.pk.map((k) => quoted(k)).join(',');
      const { rows } = await src.query('select row_to_json(x)::text as record from ' + table + ' x');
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
        await dst.query('select setval($1::regclass,$2::bigint,$3)', [name, v.n, v.is_called]);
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
