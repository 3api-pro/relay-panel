// Both sites must be independently fenced by their operators before this step.
// Reconnect only the verified destination. Never auto-promote on loss of contact.
import assert from 'node:assert/strict';
import { synchronize } from './panel-sync.mjs';

async function inspect(endpoint) {
  const { db, control, name, system } = endpoint;
  assert.match(name, /^[a-z][a-z0-9_]{0,62}$/);
  assert.match(system, /^[0-9]+$/);
  const identity =
    'select system_identifier::text as system, current_database() as name, pg_is_in_recovery() as recovery from pg_control_system()';
  const [local, admin] = await Promise.all([db.query(identity), control.query(identity)]);
  assert.deepEqual(local.rows[0], { name, system, recovery: false });
  assert.deepEqual(admin.rows[0], { name: 'postgres', system, recovery: false });
  const {
    rows: [state],
  } = await control.query(
    `select datallowconn,
    exists(select from pg_prepared_xacts where database=d.datname) as prepared,
    exists(select from pg_subscription where subdbid=d.oid and subenabled) as subscribed,
    exists(select from pg_stat_activity where datid=d.oid and pid<>$2 and
      backend_type not in ('autovacuum worker','walsender')) as busy
    from pg_database d where datname=$1`,
    [name, db.processID],
  );
  assert.deepEqual(
    state,
    { datallowconn: false, prepared: false, subscribed: false, busy: false },
    'Both databases must be fenced and drained',
  );
}

export async function handoff(source, target) {
  assert.notEqual(source.system + '/' + source.name, target.system + '/' + target.name);
  const order = [source, target].sort((a, b) =>
    (a.system + '/' + a.name).localeCompare(b.system + '/' + b.name),
  );
  const locked = [];
  try {
    for (const peer of order) {
      const result = await peer.control.query('select pg_try_advisory_lock(2372,hashtext($1)) as held', [
        peer.name,
      ]);
      assert.ok(result.rows[0].held, 'Handoff already running');
      locked.push(peer);
    }
    for (const peer of order) await inspect(peer);
    const result = await synchronize(source.db, target.db, { apply: true });
    const verified = await synchronize(source.db, target.db);
    assert.deepEqual(verified.changes, []);
    assert.deepEqual(verified.manifest, result.manifest);
    for (const peer of order) await inspect(peer);
    await target.control.query('alter database "' + target.name + '" allow_connections true');
    return result;
  } finally {
    for (const peer of locked.reverse())
      await peer.control.query('select pg_advisory_unlock(2372,hashtext($1))', [peer.name]);
  }
}
