import pg from 'pg';
export async function walControl(action: 'status' | 'pause' | 'resume' = 'status') {
  const { RP_SYNC_SOURCE: source, RP_SYNC_TARGET: target, RP_WAL_JOB: job } = process.env;
  if (!source || !target || !job) return { configured: false, ok: false };
  const clients = [source, target].map(
    (connectionString) =>
      new pg.Client({
        connectionString,
        connectionTimeoutMillis: 4000,
        statement_timeout: 5000,
        query_timeout: 6000,
      }),
  );
  try {
    const { wal } = await import(new URL('../../../../deploy/wal.mjs', import.meta.url).href);
    for (const client of clients) {
      client.on('error', () => {});
      await client.connect();
    }
    const [a, b] = clients;
    const status = await wal(a, b, job, 'status');
    if (action !== 'status') {
      if (!status.linked || status.enabled !== (action === 'pause')) throw Error();
      await wal(a, b, job, action);
    }
    return { configured: true, ok: true, ...status };
  } catch {
    return { configured: true, ok: false };
  } finally {
    await Promise.allSettled(clients.map((c) => c.end()));
  }
}
