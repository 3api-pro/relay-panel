import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { verifyRestore } from './restore-parity.mjs';

const file = new URL(import.meta.url);
const sha256 = createHash('sha256')
  .update((await import('node:fs')).readFileSync(file))
  .digest('hex');
const expected = {
  database: 'test',
  records: 2,
  last: 4,
  digest: 'a'.repeat(64),
  billed: '1.234567890123456789',
  missing: 0,
  duplicates: 0,
};
const input = {
  file,
  sha256,
  database: 'test',
  expected,
  restored: { ...expected },
};
assert.equal((await verifyRestore(input)).writeAuthorized, false);
for (const patch of [
  { records: 1 },
  { last: 5 },
  { digest: 'b'.repeat(64) },
  { billed: '1.234567890123456788' },
  { duplicates: 1 },
  { missing: 1 },
  { database: 'other' },
]) {
  await assert.rejects(
    verifyRestore({ ...input, restored: { ...expected, ...patch } }),
  );
}
await assert.rejects(verifyRestore({ ...input, sha256: '0'.repeat(64) }));
await assert.rejects(
  verifyRestore({ ...input, expected: { ...expected, duplicates: 1 } }),
);
