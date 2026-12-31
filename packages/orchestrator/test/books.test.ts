import { it, expect } from 'vitest';
import { makeTestServer } from './helpers.js';
import { sites } from '../src/db/schema.js';
import { enqueue, step } from '../src/finance/book-store.js';
import { closeDay } from '../src/finance/books.js';
it('allocates subscriptions on idle days without losing residuals', () => {
  const days = ['2026-10-01', '2026-10-02', '2026-10-03'];
  const rows = days.map((day) =>
    closeDay(
      { day, parts: [], time: 1, scanned: 0 },
      [
        {
          kind: 'subscription',
          day: days[0]!,
          end: days[2]!,
          ref: '99',
          user: '1',
          amount: 10,
          currency: 'USD',
          rate: 1,
          time: 1,
          actor: 'test',
        },
      ],
      'sub2api',
    ),
  );
  expect(rows.reduce((n, r) => n + r.charge!, 0)).toBeCloseTo(10, 8);
});
it('persists and reprices daily books, protects failed retries', async () => {
  const ts = await makeTestServer();
  try {
    const admin = await ts.seedLogin({ email: 'boss@crm.test', password: 'crm-pass-test', role: 'root' });
    const op = await ts.seedLogin({ email: 'owner@crm.test', password: 'crm-pass-test', role: 'operator' });
    const slug = 'book-test',
      day = '2026-10-01';
    const [site] = await ts.db.orm
      .insert(sites)
      .values({
        operatorId: op.operatorId,
        slug,
        label: slug,
        engine: 'newapi',
        version: '1',
        hostPort: 18423,
        baseUrl: 'http://127.0.0.1:18423',
        status: 'active',
      })
      .returning();
    let fail = false;
    const fake = ts.adapters.newapi,
      connect = fake.connect.bind(fake);
    fake.connect = async (...args) => {
      const c = await connect(...args);
      c.stats.customerCharges = async (from) => ({
        total: 2,
        items: ['1', '2'].map((id) => ({
          userId: id,
          id: fail ? '1' : id,
          createdAt: from + 'T01:00:00Z',
          channelId: '9',
          charge: 5,
        })),
      });
      return c;
    };
    const run = async () => {
      await enqueue(ts.db, site!, 'boss@crm.test', day, day, false);
      await step(ts, site!.id);
    };
    const call = (payload?: object, cookie = admin.cookie) =>
      ts.app.inject({
        method: payload ? 'POST' : 'GET',
        url: '/api/customers/books/' + slug + (payload ? '/entries' : '?month=2026-10'),
        cookies: { rp_session: cookie },
        payload,
      });
    expect((await call(undefined, op.cookie)).statusCode).toBe(403);
    await run();
    expect((await call()).json().summary).toMatchObject({ charge: 10, profit: null });
    const base = { day, currency: 'CNY' };
    const bill = { ...base, kind: 'purchase', ref: 'bill', channel: '9', amount: 32 };
    expect((await call(bill)).statusCode).toBe(400);
    expect((await call({ ...base, kind: 'fx', ref: 'fx', amount: 0.125 })).statusCode).toBe(200);
    expect((await call(bill)).statusCode).toBe(200);
    expect((await call(bill)).statusCode).toBe(409);
    expect((await call({ ...base, kind: 'statement', ref: 'statement', amount: 80, cost: 33 })).statusCode).toBe(
      200,
    );
    fail = true;
    await run();
    const report = (await call()).json();
    const read = async (path: string) =>
      ts.app.inject({ url: '/api/customers/books/' + slug + path, cookies: { rp_session: admin.cookie } });
    const slim = (await read('?month=2026-10&compact=1')).json();
    expect(slim.days[0].lines).toEqual([]);
    expect(slim.summary.customers).toEqual([]);
    const paged = await read('/lines?month=2026-10&search=1');
    expect(paged.json()).toMatchObject({ total: 1, rows: [{ user: '1', profit: 3, cost: 2 }] });
    expect((await read('/lines?month=2026-10&day=2026-09-01')).statusCode).toBe(400);
    expect((await read('/lines?month=2026-10&page=1')).json()).toEqual({ total: 2, rows: [] });
    expect(report.job.error).toBe(day);
    expect(report.summary).toMatchObject({ cost: 4, profit: 6, mismatches: 1 });
    expect(report.days[0].lines[0].cost).toBe(2);
    expect((await call({ void: 'bill', time: report.items[1].time })).statusCode).toBe(200);
    expect((await call()).json().summary.profit).toBeNull();
  } finally {
    await ts.close();
  }
});
