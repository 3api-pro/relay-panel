import assert from 'node:assert/strict';
import { verifyReceipt } from './region-refresh.mjs';
const now = Date.now();
const databases = ['a', 'b'].map((name) => ({ name, tables: 2, skip: ['public.logs'] }));
const checks = databases.map(({ name }) => ({ name, checked: 2, skipped: 1 }));
const proof = { ok: true, time: now, checks };
verifyReceipt(proof, databases, now);
for (const invalid of [
  { ok: false },
  { time: now + 1 },
  { time: now - 5400000 },
  { time: null },
  { checks: checks.slice(1) },
  { checks: [checks[0], checks[0]] },
  { checks: [checks[0], { ...checks[1], checked: 1 }] },
  { checks: [checks[0], { ...checks[1], skipped: 2 }] },
]) {
  assert.throws(() => verifyReceipt({ ...proof, ...invalid }, databases, now));
}
assert.throws(() => verifyReceipt(proof, [databases[0], databases[0]], now));
console.log('Regional receipt validation PASS');
