// Only for an offline Sub2API staging database. A reviewed mapping binds source plans
// to target groups. Never reuse customer secrets or replay payment callbacks.
import pg from 'pg';
import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const sha = (data) => createHash('sha256').update(data).digest('hex');
export async function importArchive(db, pack, bindings, confirm = '') {
  const { source, groups } = bindings;
  assert.match(source, /^[a-z0-9-]{1,48}$/);
  assert.equal(pack.target, 'sub2api');
  assert.ok(!Object.keys(pack.review ?? {}).length);
  const {
    rows: [{ name }],
  } = await db.query('select current_database() as name');
  assert.match(name, /^rp_import_[a-z0-9_]+$/);
  const receipt = sha(JSON.stringify([name, pack, bindings]));
  if (confirm) assert.equal(confirm, receipt);
  await db.query('begin isolation level serializable');
  try {
    await db.query(
      "set local search_path=pg_catalog,public;set local lock_timeout='2s';set local statement_timeout='20s'",
    );
    await db.query(
      'lock table public.api_keys, public.payment_orders, public.user_subscriptions in share row exclusive mode',
    );
    const users = new Map(),
      seen = new Set(),
      counts = { tokens: 0, subscriptions: 0, bills: 0 };
    const plans = new Set(pack.plans.map((p) => p.source_ref));
    for (const u of pack.users) {
      const uid = String(pack.mapped[u.source_ref]);
      assert.match(u.source_ref, /^newapi:users:[1-9]\d*$/);
      assert.match(uid, /^[1-9]\d*$/);
      assert.ok(!users.has(u.source_ref) && !seen.has(uid));
      const { rowCount } = await db.query(
        "select id from public.users where id=$1 and lower(email)=$2 and role='user' and deleted_at is null for share",
        [uid, u.email.toLowerCase()],
      );
      assert.equal(rowCount, 1);
      users.set(u.source_ref, uid);
      seen.add(uid);
    }
    for (const kind of Object.keys(counts)) {
      for (const row of pack[kind]) {
        const uid = users.get(row.user_ref);
        assert.ok(uid && !seen.has(row.source_ref));
        assert.match(row.source_ref, new RegExp('^newapi:' + kind + ':[1-9][0-9]*$'));
        seen.add(row.source_ref);
        const tag = 'rp-' + sha(source + '/' + row.source_ref).slice(0, 40);
        let result;
        if (kind === 'tokens') {
          assert.equal(row.enabled, false);
          assert.equal(row.credential, 'reissue');
          assert.ok(row.name && row.name.length <= 50);
          const label = row.name + ' ' + tag;
          result = await db.query(
            "insert into public.api_keys(user_id,key,name,status) select $1,$2,$3::text,'disabled' where not exists(select 1 from public.api_keys where name=$3) returning id",
            [uid, 'sk-' + randomBytes(32).toString('hex'), label],
          );
          assert.equal(
            (
              await db.query(
                "select id from public.api_keys where id=$1 and user_id=$2 and status='disabled' and name=$3",
                [result.rows[0]?.id, uid, label],
              )
            ).rowCount,
            1,
          );
        } else if (kind === 'subscriptions') {
          assert.ok(plans.has(row.plan_ref) && (!row.plans_ref || row.plans_ref === row.plan_ref));
          const gid = groups[row.plan_ref];
          if (row.status === 'active') assert.equal(bindings.unused?.[row.source_ref], true);
          assert.ok(Number.isSafeInteger(gid) && gid > 0);
          assert.ok(
            Number.isSafeInteger(row.start) &&
              Number.isSafeInteger(row.end) &&
              row.start > 0 &&
              row.start < row.end,
          );
          assert.ok(['expired', 'active'].includes(row.status));
          result = await db.query(
            `insert into public.user_subscriptions(user_id,group_id,starts_at,expires_at,status,notes)
            select $1,id,to_timestamp($3),to_timestamp($4),$5::text,$6 from public.groups
            where id=$2 and deleted_at is null and status='active' and subscription_type='subscription'
            and to_timestamp($3)<=now() and (to_timestamp($4)>now())=($5='active') returning id`,
            [uid, gid, row.start, row.end, row.status, tag],
          );
          assert.equal(
            (
              await db.query(
                'select id from public.user_subscriptions where id=$1 and user_id=$2 and group_id=$3 and starts_at=to_timestamp($4) and expires_at=to_timestamp($5) and status=$6',
                [result.rows[0]?.id, uid, gid, row.start, row.end, row.status],
              )
            ).rowCount,
            1,
          );
        } else {
          assert.equal(row.currency, 'USD');
          assert.equal(row.status, 'paid');
          const payment = bindings.payments[row.source_ref];
          assert.equal(payment.type, 'balance');
          assert.equal(payment.paidAmount, row.amount);
          assert.ok([payment.expires, payment.paid, payment.completed].every(Number.isSafeInteger));
          assert.ok(
            payment.expires >= row.created_at &&
              payment.paid >= row.created_at &&
              payment.completed >= payment.paid,
          );
          assert.match(String(row.amount), /^[0-9]{1,12}(?:\.[0-9]{1,2}0*)?$/);
          assert.ok(Number.isSafeInteger(row.created_at) && row.created_at > 0);
          result = await db.query(
            `insert into public.payment_orders(user_id,amount,pay_amount,status,order_type,payment_type,out_trade_no,created_at,expires_at,paid_at,completed_at)
            select $1,$2,$2,'COMPLETED','balance','migration',$3,to_timestamp($4),to_timestamp($5),to_timestamp($6),to_timestamp($7)
            where to_timestamp($7)<=now() returning id`,
            [uid, row.amount, tag, row.created_at, payment.expires, payment.paid, payment.completed],
          );
          assert.equal(
            (
              await db.query(
                "select id from public.payment_orders where id=$1 and user_id=$2 and amount=$3 and pay_amount=$3 and status='COMPLETED' and out_trade_no=$4",
                [result.rows[0]?.id, uid, row.amount, tag],
              )
            ).rowCount,
            1,
          );
        }
        assert.equal(result.rowCount, 1);
        counts[kind]++;
      }
    }
    await db.query(confirm ? 'commit' : 'rollback');
    return { receipt, counts, committed: !!confirm };
  } catch (e) {
    await db.query('rollback');
    throw e;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const url = new URL(process.env.RP_IMPORT_DB);
  assert.equal(url.hostname, '127.0.0.1');
  const db = new pg.Client({ connectionString: url.href });
  try {
    await db.connect();
    const [pack, bindings] = await Promise.all(
      process.argv.slice(2, 4).map(async (f) => JSON.parse(await readFile(f, 'utf8'))),
    );
    console.log(await importArchive(db, pack, bindings, process.argv[4]));
  } catch {
    console.error('Import rejected. Verify staging schema, references, precision and conflicts.');
    process.exitCode = 1;
  } finally {
    await db.end();
  }
}
