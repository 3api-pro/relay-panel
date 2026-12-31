import { readFile, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
export async function restoreHealth(directory: string) {
  const schema = z.object({
    slot: z.number().int(),
    state: z.enum(['ok', 'retry', 'failed']),
    attempt: z.number().int().min(1).max(3),
    consecutive: z.number().int().nonnegative(),
    checkedAt: z.string().datetime(),
    lastSuccess: z.union([z.string().datetime(), z.literal('')]),
  });
  return Promise.all(
    [0, 1, 2, 3, 4].map(async (slot) => {
      const file = join(directory, 'restore-' + slot + '.json');
      try {
        const info = await lstat(file);
        if (!info.isFile() || info.size > 2048) throw Error();
        const row = schema.parse(JSON.parse(await readFile(file, 'utf8')));
        const age = Date.now() - Date.parse(row.checkedAt);
        if (
          row.slot !== slot ||
          age < 0 ||
          (row.state === 'ok' &&
            (!row.consecutive ||
              !row.lastSuccess ||
              Date.parse(row.lastSuccess) !== Date.parse(row.checkedAt)))
        )
          throw Error();
        return {
          ...row,
          state: age > (row.state === 'retry' ? 15 * 60000 : 36 * 3600000) ? 'stale' : row.state,
        };
      } catch {
        return { slot, state: 'unknown', attempt: 0, consecutive: 0, lastSuccess: '' };
      }
    }),
  );
}
