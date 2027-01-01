// Native PostgreSQL logical replication, for an isolated and otherwise unwritten subscriber.
// The subscriber resolves its own libpq service. Never interpolate a password into SQL.
import pg from 'pg';
import { pathToFileURL } from 'node:url';
const valid = (s) => typeof s === 'string' && /^[a-z][a-z0-9_]{0,39}$/.test(s);
const requireOk = (b, msg) => {
  if (!b) throw Error(msg);
};
async function one(client, query, args = []) {
  return (await client.query(query, args)).rows[0];
}
export async function wal(a, b, job, action, tables = [], service = '') {
  requireOk(valid(job), 'Job ID required');
  const name = 'relay_wal_' + job;
  const publication = await one(a, 'select pubname from pg_publication where pubname=$1', [name]);
  const subscription = await one(
    b,
    `select oid,subenabled,suborigin,subslotname,subpublications from pg_subscription where subname=$1 and subdbid=(select oid from pg_database where datname=current_database())`,
    [name],
  );
  const slot = await one(
    a,
    "select database=current_database() and plugin='pgoutput' as owned,active,wal_status,pg_wal_lsn_diff(pg_current_wal_lsn(),confirmed_flush_lsn)::text as lag from pg_replication_slots where slot_name=$1",
    [name],
  );
  const linked =
    publication &&
    slot?.owned &&
    subscription?.subslotname === name &&
    subscription.subpublications.length === 1 &&
    subscription.subpublications[0] === name;
  if (action === 'status' || action === 'resume') {
    const published = (await a.query(
      "select schemaname,tablename,rowfilter from pg_publication_tables where pubname=$1", [name],
    )).rows;
    const data = subscription
      ? (
          await b.query(
            'select srrelid::regclass::text as relation,srsubstate as state,n.nspname,c.relname from pg_subscription_rel join pg_class c on c.oid=srrelid join pg_namespace n on n.oid=c.relnamespace where srsubid=$1',
            [subscription.oid],
          )
        ).rows
      : [];
    const covered = published.length > 0 && published.length === data.length &&
      published.every((p) => p.rowfilter === null &&
        data.some((d) => d.nspname === p.schemaname && d.relname === p.tablename));
    const safe = covered && subscription?.suborigin === 'none' &&
      ['reserved', 'extended'].includes(slot?.wal_status);
    if (action === 'resume') {
      requireOk(linked, 'Link mismatch');
      requireOk(safe, 'Unsafe replication origin, coverage or slot');
      await b.query('alter subscription ' + name + ' enable');
      return { job, action };
    }
    const heartbeat =
      subscription &&
      (await one(
        b,
        `select extract(epoch from clock_timestamp()-max(last_msg_receipt_time))::int as seconds from pg_stat_subscription where subid=$1 and relid is null`,
        [subscription.oid],
      ));
    const silenceSeconds = heartbeat?.seconds ?? null;
    const delayed =
      silenceSeconds === null || silenceSeconds > 90 || slot?.lag == null || Number(slot.lag) > 16777216;
    return {
      silenceSeconds,
      delayed,
      job,
      linked: !!linked,
      enabled: !!subscription?.subenabled,
      active: !!slot?.active,
      lagBytes: slot?.lag ?? null,
      wal: slot?.wal_status ?? null,
      covered,
      tables: data.map(({ relation, state }) => ({ relation, state })),
      ready:
        !!linked &&
        !!subscription.subenabled &&
        !delayed &&
        safe &&
        slot.active &&
        data.length > 0 &&
        data.every((x) => x.state === 'r'),
    };
  }
  if (['pause', 'detach'].includes(action)) {
    requireOk(linked, 'Link mismatch');
    if (action === 'detach') {
      requireOk(!subscription.subenabled && !slot.active, 'Pause first');
      await b.query('alter subscription ' + name + ' set (slot_name=none)');
      await b.query('drop subscription ' + name);
      await a.query('select pg_drop_replication_slot($1)', [name]);
      await a.query('drop publication ' + name);
    } else await b.query('alter subscription ' + name + ' disable');
    return { job, action };
  }
  // Prepare the return direction without opening a second writer or copying the baseline.
  // Activation requires a fresh slot and independent proof of fencing and data parity.
  const reverse = action === 'stage-return';
  requireOk(
    (reverse || ['check', 'start'].includes(action)) &&
      !publication &&
      !subscription &&
      !slot &&
      valid(service) &&
      tables.length > 0 &&
      tables.every(valid) &&
      new Set(tables).size === tables.length,
    'Invalid or existing job',
  );
  requireOk((await one(a, 'show wal_level')).wal_level === 'logical', 'Logical WAL required');
  requireOk(a.database !== b.database || a.host !== b.host || a.port !== b.port, 'Same database');
  const names = [];
  for (const table of tables) {
    const name = 'public."' + table + '"';
    const schema = async (c) =>
      (
        await c.query(
          `select attname,format_type(atttypid,atttypmod) as type,attnotnull,attgenerated,attidentity,coalesce(attnum=any(i.indkey),false) as pk from pg_attribute a join pg_class r on r.oid=a.attrelid and r.relkind='r' and r.relpersistence='p' left join pg_index i on i.indrelid=r.oid and i.indisprimary where a.attrelid=$1::regclass and attnum>0 and not attisdropped order by attnum`,
          [name],
        )
      ).rows;
    const left = await schema(a),
      right = await schema(b);
    requireOk(
      left.some((c) => c.pk) &&
        left.every((c) => !c.attgenerated) &&
        JSON.stringify(left) === JSON.stringify(right),
      'Schema mismatch or missing primary key',
    );
    if (reverse) {
      const inbound = await one(a, `select s.suborigin,r.srsubstate from pg_subscription_rel r
        join pg_subscription s on s.oid=r.srsubid where r.srrelid=$1::regclass`, [name]);
      requireOk(inbound?.suborigin === 'none' && inbound.srsubstate === 'r', 'Unsafe forward origin or baseline');
    } else requireOk(!(await one(b, 'select 1 from ' + name + ' limit 1')), 'Target must be empty');
    requireOk(
      !(await one(b, 'select 1 from pg_subscription_rel where srrelid=$1::regclass', [name])),
      'Already subscribed',
    );
    names.push(name);
  }
  if (action === 'check') return { job, tables, checked: true };
  let published = false,
    created = false;
  try {
    await a.query(
      'create publication ' + name + ' for table ' + names.join(',') + " with (publish='insert, update, delete')",
    );
    published = true;
    if (reverse) {
      await b.query(
        `create subscription ${name} connection 'service=${service} application_name=${name}' publication ${name} with (connect=false,copy_data=false,disable_on_error=true,origin=none)`,
      );
      return { job, action, enabled: false };
    }
    await a.query("select pg_create_logical_replication_slot($1,'pgoutput')", [name]);
    created = true;
    await b.query(
      `create subscription ${name} connection 'service=${service} application_name=${name}' publication ${name} with (create_slot=false,copy_data=true,disable_on_error=true,origin=none)`,
    );
    return { job, action };
  } catch (e) {
    // If the connection was lost after commit, leave resources for inspection.
    if (!(await one(b, 'select 1 from pg_subscription where subname=$1', [name]))) {
      if (created) await a.query('select pg_drop_replication_slot($1)', [name]);
      if (published) await a.query('drop publication ' + name);
    }
    throw e;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [job, action, ...tables] = process.argv.slice(2);
  const { RP_SYNC_SOURCE: src, RP_SYNC_TARGET: dst, RP_WAL_SERVICE: service } = process.env;
  if (!src || !dst || !action)
    throw Error(
      'RP_SYNC_SOURCE, RP_SYNC_TARGET and subscriber RP_WAL_SERVICE required. JOB check|start|stage-return|status|pause|resume|detach [TABLE ...]',
    );
  const clients = [src, dst].map(
    (connectionString) =>
      new pg.Client({ connectionString, connectionTimeoutMillis: 15000, statement_timeout: 60000 }),
  );
  try {
    for (const c of clients) await c.connect();
    console.log(JSON.stringify(await wal(...clients, job, action, tables, service)));
  } catch (e) {
    console.error('WAL operation failed', e.code || 'check schema, permissions and job status');
    process.exitCode = 1;
  } finally {
    for (const c of clients) await c.end();
  }
}
