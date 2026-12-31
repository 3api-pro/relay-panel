// PostgreSQL to PostgreSQL. Targets must be isolated, schema-compatible staging databases.
import pg from 'pg';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
const quote = (s) => {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(s)) throw Error('Invalid identifier');
  return '"' + s + '"';
};
export async function sync(source, target, table, apply = false) {
  const name = 'public.' + quote(table);
  const describe = async (client) =>
    (
      await client.query(
        `select a.attname as col,format_type(a.atttypid,a.atttypmod) as type,
 a.attgenerated as generated,a.attidentity as identity, coalesce(a.attnum=any(i.indkey),false) as pk,pg_get_serial_sequence($1,a.attname) as seq
 from pg_attribute a left join pg_index i on i.indrelid=a.attrelid and i.indisprimary
 where a.attrelid=$1::regclass and a.attnum>0 and not a.attisdropped order by a.attnum`,
        [name],
      )
    ).rows;
  const cols = await describe(source),
    other = await describe(target);
  const keys = cols.filter((c) => c.pk);
  if (
    !['integer', 'bigint', 'smallint', 'uuid', 'text'].includes(keys[0]?.type) ||
    JSON.stringify(cols) !== JSON.stringify(other) ||
    keys.length !== 1 ||
    cols.some((c) => c.generated || c.identity === 'a' || c.col === '__rp_hash')
  )
    throw Error('Schema mismatch or unsupported primary key');
  const pk = quote(keys[0].col),
    fields = cols.map((c) => quote(c.col)).join(',');
  const changes = cols
    .filter((c) => !c.pk)
    .map((c) => quote(c.col) + '=excluded.' + quote(c.col))
    .join(',');
  const totals = { transferred: 0, scanned: 0, inserted: 0, updated: 0, unchanged: 0, conflicts: 0, missing: 0 };
  const signature = createHash('sha256')
    .update(JSON.stringify([source.host, source.port, source.database, table]))
    .digest('hex');
  await source.query('begin isolation level repeatable read read only');
  try {
    await target.query('begin');
    await target.query("set local lock_timeout='5s'");
    if (
      !(await target.query('select pg_try_advisory_xact_lock(hashtext($1)) ok', ['relay.sync.' + name])).rows[0].ok
    )
      throw Error('Busy');
    await source.query("set local time zone 'UTC'");
    await target.query("set local time zone 'UTC'");
    await target.query('create schema if not exists relay_sync');
    await target.query(
      'create table if not exists relay_sync.receipts(origin text,ref text,digest text not null,primary key(origin,ref))',
    );
    await target.query(
      'create temp table incoming on commit drop as select ' +
        pk +
        ',null::text as __rp_hash from ' +
        name +
        ' with no data',
    );
    await target.query('create temp table payloads (like ' + name + ') on commit drop');
    await source.query(
      `declare changes no scroll cursor for select ${pk}::text as ref,encode(sha256(convert_to(to_jsonb(s)::text,'UTF8')),'hex') as hash from ${name} s order by ${pk}`,
    );
    for (;;) {
      const batch = (await source.query('fetch forward 10000 from changes')).rows;
      if (!batch.length) break;
      totals.scanned += batch.length;
      await target.query(
        `insert into incoming select ref::${keys[0].type},hash from json_to_recordset($1::json) as x(ref text,hash text)`,
        [JSON.stringify(batch)],
      );
    }
    await target.query('create unique index on incoming(' + pk + ')');
    await target.query('analyze incoming');
    await target.query('lock table ' + name + ' in share row exclusive mode');
    await target.query(
      `create temp table decisions on commit drop as select i.${pk} as ref,case
 when t.${pk} is null then case when r.ref is null then 'inserted' else 'conflicts' end
 when r.ref is null then 'conflicts'
 when r.digest <> encode(sha256(convert_to(to_jsonb(t)::text,'UTF8')),'hex') then 'conflicts'
 when r.digest=i.__rp_hash then 'unchanged' else 'updated' end as outcome
 from incoming i left join ${name} t using(${pk}) left join relay_sync.receipts r on r.origin=$1 and r.ref=i.${pk}::text`,
      [signature],
    );
    for (const r of (await target.query('select outcome,count(*)::int n from decisions group by outcome')).rows)
      totals[r.outcome] = r.n;
    totals.missing = (
      await target.query(
        `select count(*)::int n from relay_sync.receipts r where origin=$1 and not exists(select from incoming i where i.${pk}::text=r.ref)`,
        [signature],
      )
    ).rows[0].n;
    if (totals.conflicts)
      totals.conflictSample = (
        await target.query("select ref::text from decisions where outcome='conflicts' limit 20")
      ).rows.map((r) => r.ref);
    if (apply) {
      const safe = "select ref from decisions where outcome in ('inserted','updated')";
      await target.query(
        "declare pending no scroll cursor for select ref::text from decisions where outcome in ('inserted','updated')",
      );
      for (;;) {
        const list = (await target.query('fetch forward 10000 from pending')).rows;
        if (!list.length) break;
        const values = (
          await source.query(
            `select row_to_json(s)::text as payload from ${name} s where ${pk}=any($1::${keys[0].type}[])`,
            [list.map((r) => r.ref)],
          )
        ).rows;
        if (values.length !== list.length) throw Error('Source changed');
        totals.transferred += values.length;
        await target.query(`insert into payloads select * from json_populate_recordset(null::${name},$1::json)`, [
          '[' + values.map((r) => r.payload).join(',') + ']',
        ]);
      }
      const result = await target.query(
        `insert into ${name}(${fields}) select ${fields} from payloads where true on conflict(${pk}) do ${changes ? 'update set ' + changes : 'nothing'}`,
      );
      if (result.rowCount !== totals.inserted + totals.updated) throw Error('Write mismatch');
      await target.query(
        `insert into relay_sync.receipts select $1,${pk}::text,__rp_hash from incoming where ${pk} in (${safe}) on conflict(origin,ref) do update set digest=excluded.digest`,
        [signature],
      );
      const bad = await target.query(
        `select from incoming i join ${name} t using(${pk}) where i.${pk} in (${safe}) and i.__rp_hash<>encode(sha256(convert_to(to_jsonb(t)::text,'UTF8')),'hex') limit 1`,
      );
      if (bad.rowCount) throw Error('Readback failed');
      if (keys[0].seq && totals.inserted)
        await target.query(`select setval($1,greatest(pg_sequence_last_value($1),max(${pk})),true) from ${name}`, [
          keys[0].seq,
        ]);
    }
    await target.query(apply ? 'commit' : 'rollback');
    return totals;
  } catch (e) {
    await target.query('rollback');
    throw e;
  } finally {
    await source.query('rollback');
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [table, mode = 'preview', period = '0'] = process.argv.slice(2);
  const a = process.env.RP_SYNC_SOURCE,
    b = process.env.RP_SYNC_TARGET;
  if (
    !a ||
    !b ||
    a === b ||
    !table ||
    !['preview', 'apply'].includes(mode) ||
    !/^\d{1,5}$/.test(period) ||
    (Number(period) > 0 && Number(period) < 30)
  )
    throw Error(
      'RP_SYNC_SOURCE / RP_SYNC_TARGET required. node deploy/replicate.mjs TABLE preview|apply [seconds >=30]',
    );
  const src = new pg.Client({ connectionString: a }),
    dst = new pg.Client({ connectionString: b });
  try {
    await src.connect();
    await dst.connect();
    if (src.host === dst.host && src.port === dst.port && src.database === dst.database) throw Error();
    do {
      const result = await sync(src, dst, table, mode === 'apply');
      console.log(JSON.stringify({ table, mode, ...result }));
      if (result.conflicts || result.missing) {
        process.exitCode = 2;
        break;
      }
      if (Number(period)) await new Promise((r) => setTimeout(r, Number(period) * 1000));
    } while (Number(period));
  } catch {
    console.error('Sync failed. Check schema, permissions and target constraints.');
    process.exitCode = 1;
  } finally {
    await src.end();
    await dst.end();
  }
}
