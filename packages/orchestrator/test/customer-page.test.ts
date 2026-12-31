import { it, expect } from 'vitest';
import { makeTestServer } from './helpers.js';
import { customerPage } from '../src/finance/customer-page.js';
import { bookKey } from '../src/finance/book-store.js';
import { saveState } from '../src/db/state.js';

it('bounds a 10,001 customer report and preserves unknown amounts across days', async () => {
  const ts = await makeTestServer();
  try {
    const days = ['2026-12-01', '2026-12-02'];
    const lines = Array.from({ length: 10001 }, (_, i) => ({
      user: String(i + 1),
      count: 1,
      charge: 5,
      cost: 2,
      profit: 3,
    }));
    await saveState(ts.db, bookKey(1, days[0]!), { lines });
    await saveState(ts.db, bookKey(1, days[1]!), {
      lines: [{ user: '10001', count: 2, charge: 5, cost: null, profit: null }],
    });
    await saveState(ts.db, bookKey(2, days[0]!), {
      lines: [{ user: '10001', count: 100, charge: 500, cost: 10, profit: 490 }],
    });
    const last = await customerPage(ts.db, 1, days, '', 500);
    expect(last).toEqual({
      total: 10001,
      rows: [{ user: '10001', count: 3, charge: 10, cost: null, profit: null }],
    });
    const first = await customerPage(ts.db, 1, days, '', 0);
    expect(first.rows).toHaveLength(20);
    expect(JSON.stringify(first).length).toBeLessThan(2000);
  } finally {
    await ts.close();
  }
}, 20000);
