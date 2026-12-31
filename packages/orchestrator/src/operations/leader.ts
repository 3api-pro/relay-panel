import pg from 'pg';
import { setTimeout as wait } from 'node:timers/promises';

// Hold a dedicated session before bootstrap, migrations, workers or HTTP.
export async function acquire(connectionString: string, unsupported: boolean) {
  if (unsupported || !/^postgres(ql)?:\/\//.test(connectionString))
    throw Error('HA requires standalone PostgreSQL and external sites');
  const client = new pg.Client({
    connectionString,
    connectionTimeoutMillis: 5000,
    query_timeout: 4000,
    keepAlive: true,
  });
  const lost = () => {
    console.error('Leadership connection lost');
    process.exit(1);
  };
  client.on('error', lost);
  await client.connect();
  client.on('end', lost);
  while (
    !(await client.query('select pg_try_advisory_lock(231031,hashtext(current_database())) as held')).rows[0].held
  )
    await wait(2000);
  let pending = false;
  const timer = setInterval(() => {
    if (pending) return;
    pending = true;
    void client.query('select 1').then(() => {
      pending = false;
    }, lost);
  }, 2000);
  return async () => {
    clearInterval(timer);
    client.off('end', lost);
    await client.end();
  };
}
