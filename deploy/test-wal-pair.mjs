import assert from 'node:assert/strict';
import { checkPair } from './wal-pair.mjs';
const now = Date.now(),
  nonce = 'a'.repeat(32);
const expected = {
  primary: '123',
  standby: '456',
  name: 'demo',
  forward: 'pub_a',
  reverse: 'pub_b',
  tables: 3,
  nonce,
};
const left = {
  system: '123',
  database: 'demo',
  level: 'logical',
  appWriters: 0,
  at: now,
  publication: 'pub_a',
  subscription: 'pub_b',
  origin: 'none',
  slot: 'pub_a',
  active: true,
  enabled: true,
  healthy: true,
  errors: 0,
  ready: 3,
  total: 3,
  published: 3,
  identities: 3,
  lag: '0',
  sent: nonce,
  received: nonce,
  manifest: '1'.repeat(64),
};
const right = { ...left, system: '456', publication: 'pub_b', subscription: 'pub_a', slot: 'pub_b' };
assert.equal(checkPair(left, right, expected, now).writeAuthorized, false);
for (const change of [
  { system: '456' },
  { origin: 'any' },
  { errors: 1 },
  { ready: 2 },
  { published: 2 },
  { appWriters: 1 },
  { at: now - 91000 },
  { at: now + 6000 },
  { active: false },
  { slot: 'pub_b' },
  { identities: 2 },
  { lag: '1' },
  { lag: null },
  { manifest: '2'.repeat(64) },
  { sent: null },
  { received: 'b'.repeat(32) },
  { enabled: false },
  { healthy: false },
]) {
  assert.throws(() => checkPair({ ...left, ...change }, right, expected, now));
}
assert.throws(() => checkPair(left, right, { ...expected, nonce: 'b'.repeat(32) }, now));
console.log('Bidirectional WAL evidence guards PASS');
