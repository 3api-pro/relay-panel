import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';

// Compare the actual restored ledger to the snapshot taken for this archive.
// A valid backup is only one prerequisite for moving the writer.
export async function verifyRestore({
  database,
  file,
  sha256,
  expected,
  restored,
}) {
  assert(typeof database === 'string' && database.length > 0);
  assert.match(sha256, /^[a-f0-9]{64}$/i);
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  assert(
    bytes > 0 && hash.digest('hex') === sha256.toLowerCase(),
    'Archive digest mismatch',
  );
  for (const ledger of [expected, restored]) {
    assert.equal(ledger.database, database);
    assert(Number.isSafeInteger(ledger.records) && ledger.records > 0);
    assert(Number.isSafeInteger(ledger.last) && ledger.last > 0);
    assert.match(ledger.digest, /^[a-f0-9]{64}$/);
    assert.match(ledger.billed, /^-?\d+(\.\d+)?$/);
    assert.equal(ledger.missing, 0);
    assert.equal(ledger.duplicates, 0);
  }
  for (const key of ['records', 'last', 'digest', 'billed']) {
    assert(expected[key] === restored[key], 'Restored ledger mismatch: ' + key);
  }
  return { database, records: restored.records, bytes, writeAuthorized: false };
}
