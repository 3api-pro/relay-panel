import { eq, sql } from 'drizzle-orm';
import type { Db } from './client.js';
import { appSettings } from './schema.js';

export async function readState<T>(db: Db, key: string, initial: T): Promise<T> {
  const [row] = await db.orm.select().from(appSettings).where(eq(appSettings.key, key));
  return row ? row.value as T : initial;
}

export async function saveState(db: Db, key: string, value: Record<string, unknown>) {
  await db.orm.insert(appSettings).values({ key, value }).onConflictDoUpdate({
    target: appSettings.key, set: { value, updatedAt: sql`now()` },
  });
}

// Transaction-scoped, including when the row does not yet exist. Only use tx.orm inside.
export function locked<T>(db: Db, key: string, work: (tx: Db) => Promise<T>) {
  return db.orm.transaction(async orm => {
    if (db.kind === 'pg') await orm.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
    // PGlite serializes transactions on its single connection.
    return work({ ...db, orm });
  });
}
