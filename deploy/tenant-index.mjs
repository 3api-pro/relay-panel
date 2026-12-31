// Explicit maintenance step. Keep concurrent DDL out of the automatic updater.
import { pathToFileURL } from 'node:url';
import { makeDb } from '../packages/orchestrator/dist/db/client.js';
export async function optimize(db) {
  if (db.kind !== 'pg') throw Error('PostgreSQL required');
  await db.exec(
    'create index concurrently if not exists relay_sites_owner_status on public.sites (operator_id,status) include (readonly)',
  );
  await db.exec(
    'create index concurrently if not exists relay_audit_actor_time on public.audit_events (actor,created_at desc) include (action) where ok',
  );
  const indexes = await db.query(
    "select indexname from pg_indexes where schemaname='public' and indexname in ('relay_sites_owner_status','relay_audit_actor_time')",
  );
  if (indexes.length !== 2) throw Error('Missing indexes');
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] !== '--apply' || !process.env.RP_DB) throw Error('RP_DB and --apply required');
  const db = await makeDb(process.env.RP_DB);
  try {
    await optimize(db);
  } finally {
    await db.close();
  }
}
