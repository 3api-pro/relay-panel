import assert from 'node:assert/strict';
import { assess } from './wal-window.mjs';
const day = Array.from({ length: 1441 }, (_, i) => [
  i * 60,
  [['one', 'online', '0', '0']],
]);
const test = (rows, now = 86400) =>
  assess([day, rows], ['one'], now)[1].accepted;
assert(test(day));
assert(!test(day.slice(1)));
assert(!test(day.toSpliced(50, 1)));
assert(!test(day, 86600));
assert(!test(day.with(-1, [86400, [['one', 'online', '0', '5']]])));
for (const value of [
  [],
  [['one', 'waiting', '0', '0']],
  [['one', 'online', '1', '0']],
  [['one', 'online', '0', '-1']],
])
  assert.throws(() => test(day.with(12, [720, value])));
assert.throws(() => test(day.with(2, day[1])));
