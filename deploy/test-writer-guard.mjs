import assert from 'node:assert/strict';
import fs from 'node:fs';
import pg from 'pg';
const url = new URL(process.env.RP_LOAD_TEST_DB);
assert.equal(url.hostname, '127.0.0.1');
const clients = [];
async function connect(role) {
  const c = new pg.Client({ connectionString: url.href });
  await c.connect();
  clients.push(c);
  if (role) await c.query('set session authorization ' + role);
  return async (sql, args) => (await c.query(sql, args)).rows?.[0]?.v;
}
const admin = await connect();
let installed = false,
  roles = false;
try {
  await admin(
    fs.readFileSync(new URL('./writer-guard.sql', import.meta.url), 'utf8'),
  );
  installed = true;
  await admin(`begin;create role wg_east nologin;create role wg_west nologin;
 grant usage on schema writer_guard to wg_east,wg_west;
 grant execute on function writer_guard.admit(text,bigint,text,text,text),writer_guard.admit(text,bigint,text,text,text,uuid),writer_guard.finish(text,bigint,uuid,text) to wg_east,wg_west;commit`);
  roles = true;
  const [east, peer, west] = await Promise.all(
    ['wg_east', 'wg_east', 'wg_west'].map(connect),
  );
  await admin(`insert into writer_guard.sites(site,owner_login) values('native','region_a');
    insert into writer_guard.slots values ('native','wg_east','region_a','native-owner'),
    ('native','wg_west','region_a','native-http-web')`);
  const native = (client, job, id, parent = null) =>
    client("select writer_guard.admit('native',1,$1,$2,repeat('b',64),$3) v", [
      job,
      id,
      parent,
    ]);
  const close = (client, ticket) =>
    client("select writer_guard.finish('native',1,$1,'ok')", [ticket]);
  await assert.rejects(native(east, '', 'bare'), /process ticket required/);
  const owner = await native(east, 'native-owner', 'p');
  await assert.rejects(native(peer, 'native-owner', 'p2'), /one_job/);
  await assert.rejects(
    native(west, 'native-owner', 'bad'),
    /process ticket required/,
  );
  const web = await native(west, 'native-http-web', 'web');
  await assert.rejects(native(east, '', 'foreign', web), /inactive process/);
  const t = await native(west, '', 'request', web);
  assert.equal(await native(east, '', 'request', owner), null);
  await assert.rejects(close(east, t), /invalid receipt/);
  await assert.rejects(close(west, web), /requests pending/);
  await close(west, t);
  await close(west, web);
  await assert.rejects(native(west, '', 'late', web), /inactive process/);
  await close(east, owner);
  for (const s of ['one', 'two', 'three', 'four']) {
    await admin(
      "insert into writer_guard.sites(site,owner_login,native_only) values($1,'wg_east',false)",
      [s],
    );
    await admin(
      "insert into writer_guard.members values($1,'wg_east'),($1,'wg_west')",
      [s],
    );
    const claim = (c, e, k = 'customer:1', job = '', body = 'a') =>
      c('select writer_guard.admit($1,$2,$3,$4,$5) v', [
        s,
        e,
        job,
        k,
        body.repeat(64),
      ]);
    const finish = (c, e, t, r = 'done') =>
      c('select writer_guard.finish($1,$2,$3,$4)', [s, e, t, r]);
    const move = (e, to) =>
      admin(
        "select writer_guard.handover($1,$2,$3,encode(sha256(convert_to($1||$2::bigint::text,'UTF8')),'hex')) v",
        [s, e, to],
      );
    const drain = (e) => admin('select writer_guard.drain($1,$2)', [s, e]);
    await assert.rejects(
      west('select writer_guard.drain($1,1)', [s]),
      /permission denied/,
    );
    await assert.rejects(claim(west, 1), /fenced/);
    const picks = [];
    for (let i = 0; i < 25; i++)
      picks.push(...(await Promise.all([claim(peer, 1), claim(east, 1)])));
    assert.equal(picks.filter(Boolean).length, 1);
    const t = picks.find(Boolean);
    await assert.rejects(
      claim(peer, 1, undefined, '', 'b'),
      /different payload/,
    );
    const job = await claim(east, 1, 'tick1', 'settle');
    await assert.rejects(claim(peer, 1, 'tick2', 'settle'), /one_job/);
    await drain(1);
    await assert.rejects(claim(peer, 1, 'new'), /fenced/);
    await assert.rejects(move(1, 'wg_west'), /unsafe transfer/);
    await finish(east, 1, t);
    await assert.rejects(finish(peer, 1, t, 'changed'), /invalid receipt/);
    await assert.rejects(move(1, 'wg_west'), /unsafe transfer/);
    await finish(east, 1, job);
    await assert.rejects(move(1, 'outsider'), /unsafe transfer/);
    assert.equal(await move(1, 'wg_west'), '2');
    await assert.rejects(claim(east, 2), /fenced/);
    assert.equal(await claim(west, 2), null);
    await finish(west, 2, await claim(west, 2, 'tick2', 'settle'));
    await drain(2);
    assert.equal(await move(2, 'wg_east'), '3');
    await assert.rejects(claim(east, 1), /fenced/);
    assert.equal(await claim(east, 3), null);
  }
  console.log(
    'four sites: drain, job exclusion, retry, stale epoch and return passed',
  );
} finally {
  await Promise.all(clients.slice(1).map((c) => c.end()));
  await admin('rollback');
  if (installed) await admin('drop schema writer_guard cascade');
  if (roles) await admin('drop role wg_east,wg_west');
  await clients[0].end();
}
