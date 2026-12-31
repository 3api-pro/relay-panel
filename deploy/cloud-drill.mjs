// Dedicated acceptance test. Never open RP_DB or use a real site's backups.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { makeDb, runMigrations } from '../packages/orchestrator/dist/db/client.js';
import { loadConfig } from '../packages/orchestrator/dist/config.js';
import { drill } from '../packages/orchestrator/dist/operations/drill.js';
import { performPanelBackup } from '../packages/orchestrator/dist/operations/backup.js';
import { providers } from '../packages/orchestrator/dist/operations/offsite.js';
const targets = providers();
if (!targets.length)
  throw Error(
    'Configure a dedicated RP_S3_BUCKET or RP_OSS_BUCKET. Only disposable encrypted test objects will be uploaded.',
  );
const dir = await mkdtemp(join(tmpdir(), 'relay-cloud-check-'));
process.env.RP_BACKUP_KEY = randomBytes(32).toString('hex');
const config = loadConfig({
  RP_DB: 'pglite:memory',
  RP_BACKUP_DIRECTORY: dir,
  RP_SECRET_KEY: randomBytes(32).toString('hex'),
});
const db = await makeDb('pglite:memory');
try {
  await runMigrations(db);
  await performPanelBackup(db, config, 'local-test');
  const result = await drill(db, config, 'local-test');
  console.log(
    JSON.stringify({
      durationMs: result.ms,
      copies: result.copies.map((c) => ({
        provider: c.provider,
        object: c.name,
        restored: c.restored,
        tables: c.tables,
      })),
    }),
  );
  if (
    !result.restored ||
    result.copies.length !== targets.length ||
    result.copies.some((c) => !c.restored || !c.verified)
  )
    throw Error('Remote restoration not verified');
} finally {
  await db.close();
  await rm(dir, { force: true, recursive: true });
}
