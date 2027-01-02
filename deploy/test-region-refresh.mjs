import assert from 'node:assert/strict';
import { verifyReceipt, retrySite } from './region-refresh.mjs';
const now = Date.now();
const databases = ['a', 'b'].map((name) => ({
  name,
  tables: 2,
  skip: ['public.logs'],
}));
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

let calls = 0;
const network = () => {
  calls++;
  throw new Error('Connection terminated unexpectedly');
};
const noop = () => {};
const delays = [];
assert.equal(
  await retrySite(
    () => (calls < 2 ? network() : 42),
    noop,
    (ms) => delays.push(ms),
  ),
  42,
);
assert.deepEqual(delays, [60000, 120000]);
calls = 0;
await assert.rejects(retrySite(network, noop, noop), /terminated/);
assert.equal(calls, 3);
calls = 0;
await assert.rejects(
  retrySite(
    network,
    () => {
      if (calls) throw new Error('expired');
    },
    noop,
  ),
  /expired/,
);
assert.equal(calls, 1);
for (const code of ['ERR_ASSERTION', '23505', '57014', '42501']) {
  calls = 0;
  await assert.rejects(
    retrySite(
      () => {
        calls++;
        throw Object.assign(new Error('invalid'), { code });
      },
      noop,
      noop,
    ),
    { code },
  );
  assert.equal(calls, 1);
}
