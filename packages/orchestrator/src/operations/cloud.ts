import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { appSettings } from '../db/schema.js';
import type { Db } from '../db/client.js';
import { providers } from './offsite.js';

export const provider = z.enum(['s3', 'oss']);
export const destination = z
  .object({
    provider,
    bucket: z
      .string()
      .regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/)
      .refine((x) => !x.includes('..')),
    region: z.string().regex(/^[a-z][a-z0-9-]{2,40}$/),
  })
  .strict()
  .refine((x) => (x.provider === 'oss' ? x.region.startsWith('oss-') : /^[a-z]{2}(-[a-z]+)+-\d+$/.test(x.region)));
const key = 'operations.cloud';
export async function cloud(db: Db) {
  const [row] = await db.orm.select().from(appSettings).where(eq(appSettings.key, key));
  const env = { ...process.env };
  for (const p of provider.options) {
    const d = destination.safeParse(row?.value[p]);
    if (d.success && d.data.provider === p) {
      env['RP_' + p.toUpperCase() + '_BUCKET'] = d.data.bucket;
      env[p === 's3' ? 'AWS_REGION' : 'RP_OSS_REGION'] = d.data.region;
    }
  }
  const targets = providers(env);
  return {
    env,
    targets,
    view: targets.map((p) => ({
      provider: p,
      bucket: env['RP_' + p.toUpperCase() + '_BUCKET'],
      region: env[p === 's3' ? 'AWS_REGION' : 'RP_OSS_REGION'],
    })),
  };
}
export async function saveCloud(db: Db, d: z.infer<typeof destination>) {
  const [row] = await db.orm.select().from(appSettings).where(eq(appSettings.key, key));
  const value = { ...row?.value, [d.provider]: d };
  await db.orm
    .insert(appSettings)
    .values({ key, value })
    .onConflictDoUpdate({ target: appSettings.key, set: { value, updatedAt: new Date().toISOString() } });
}
