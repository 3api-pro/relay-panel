import { it, expect } from 'vitest';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { makeTestServer } from './helpers.js';
import { sites } from '../src/db/schema.js';
import { enqueue, step, books, journal } from '../src/finance/book-store.js';
import { dates, closeDay } from '../src/finance/books.js';
import { automate, parseRates } from '../src/finance/automation.js';
import { beijingTodayStr, addDaysStr } from '../src/customers/service.js';
import { state } from '../src/finance/settlement.js';

it('converts cross rates and allocates by actual charge within a model', () => {
  const feed = parseRates(
    "<Cube time='2026-09-01'><Cube currency='USD' rate='1.2'/><Cube currency='CNY' rate='8'/></Cube>",
  );
  expect(feed.rates.find((r) => r.currency === 'CNY')?.amount).toBe(0.15);
  const day = feed.day;
  const b = closeDay(
    {
      day,
      time: 1,
      scanned: 2,
      parts: [1, 3].map((n) => ({
        day,
        user: String(n),
        channel: '9',
        model: 'a',
        count: 1,
        latest: 0,
        charge: n,
        cost: 0,
        subscription: '',
      })),
    },
    [
      {
        day,
        kind: 'purchase',
        model: 'a',
        basis: 'usage',
        channel: '9',
        amount: 8,
        currency: 'USD',
        ref: 'x',
        actor: 'a',
        rate: 1,
        time: 1,
      },
    ],
    'newapi',
  );
  expect(b.lines.map((l) => l.cost)).toEqual([2, 6]);
});
it('imports automatically once, closes, blocks edits and reverses with a refund receivable', async () => {
  const ts = await makeTestServer(),
    dir = await mkdtemp(join(tmpdir(), 'settlement-'));
  const original = process.env.RELAY_BILL_INBOX;
  try {
    process.env.RELAY_BILL_INBOX = dir;
    const root = await ts.seedLogin({ email: 'admin@settle.test', password: 'settle-test1', role: 'root' });
    const op = await ts.seedLogin({ email: 'op@settle.test', password: 'settle-test1', role: 'operator' });
    const slug = 'settle-test',
      day = '2026-02-01',
      later = '2026-03-01';
    const [site] = await ts.db.orm
      .insert(sites)
      .values({
        operatorId: op.operatorId,
        slug,
        label: slug,
        engine: 'newapi',
        version: '1',
        hostPort: 18466,
        baseUrl: 'http://127.0.0.1:18466',
        status: 'active',
      })
      .returning();
    const id = site!.id;
    const fake = ts.adapters.newapi,
      connect = fake.connect.bind(fake);
    fake.connect = async (...args) => {
      const c = await connect(...args);
      c.stats.customerCharges = async (from) => ({
        total: from === day ? 2 : 0,
        items:
          from === day
            ? ['1', '2'].map((u) => ({
                id: u,
                userId: u,
                model: 'm',
                tokens: u === '1' ? 10 : 30,
                channelId: '9',
                charge: 5,
                createdAt: from + 'T01:00:00Z',
              }))
            : [],
      });
      return c;
    };
    const call = (payload?: object, path = '/settlement', cookie = root.cookie) =>
      ts.app.inject({
        url: '/api/customers/books/' + slug + path,
        method: payload ? 'POST' : 'GET',
        cookies: { rp_session: cookie },
        payload,
      });
    const close = { op: 'close', month: '2026-02', confirm: '2026-02' };
    expect((await call(close)).statusCode).toBe(409);
    expect((await call(close, '/settlement', op.cookie)).statusCode).toBe(403);
    await enqueue(ts.db, site!, 'root', day, later, false);
    for (const d of dates(day, later)) {
      await step(ts, id);
      if (d !== later)
        expect(
          (
            await call(
              {
                kind: 'statement',
                ref: 's' + d,
                day: d,
                currency: 'USD',
                amount: d === day ? 10 : 0,
                cost: d === day ? 8 : 0,
              },
              '/entries',
            )
          ).statusCode,
        ).toBe(200);
    }
    const invoice = { day, ref: 'buy', channel: '9', model: 'm', amount: 8, currency: 'USD', basis: 'tokens' };
    await writeFile(join(dir, slug + '.json'), JSON.stringify([invoice]));
    expect(
      (await call({ op: 'settings', config: { fx: true, inbox: true, brief: true, margin: 30 } })).statusCode,
    ).toBe(200);
    const yesterday = addDaysStr(beijingTodayStr(), -1);
    await enqueue(ts.db, site!, 'root', yesterday, yesterday, false);
    await step(ts, id);
    for (let n = 0; n < 2; n++)
      await automate(ts, async () => ({ day: beijingTodayStr(), rates: [{ currency: 'CNY', amount: 0.15 }] }));
    expect((await journal(ts.db, id)).filter((r) => r.kind === 'fx')).toHaveLength(1);
    expect((await state(ts.db, id)).last).toBe(yesterday);
    expect((await books(ts.db, id, [day]))[0]?.lines.map((l) => l.cost)).toEqual([2, 6]);
    expect((await call({ op: 'import', rows: [{ ...invoice, amount: 3 }] })).statusCode).toBe(409);
    const pay = { op: 'cash', row: { day, ref: 'p1', invoice: 'buy', amount: 3 } };
    expect((await call(pay)).statusCode).toBe(200);
    expect((await call({ ...pay, row: { ...pay.row, ref: 'p2', amount: 6 } })).statusCode).toBe(409);
    expect((await call(close)).statusCode).toBe(200);
    expect((await call({ from: day, to: day, auto: false }, '/collect')).statusCode).toBe(409);
    expect(
      (await call({ kind: 'income', day, ref: 'x', user: '1', currency: 'USD', amount: 1 }, '/entries'))
        .statusCode,
    ).toBe(409);
    const reverse = { op: 'reverse', ref: 'buy', day: later, reason: 'supplier credit' };
    expect((await call(reverse)).statusCode).toBe(200);
    expect((await call(reverse)).statusCode).toBe(409);
    const get = async (m: string) => (await call(undefined, '?month=' + m)).json();
    expect((await get('2026-02')).settlement).toMatchObject({
      locked: true,
      ar: 0,
      ap: 5,
      net: -3,
      alerts: [day],
    });
    expect((await get('2026-03')).settlement).toMatchObject({ ar: 3, ap: 0, net: 0 });
    expect((await get('2026-03')).summary.profit).toBe(8);
  } finally {
    if (original === undefined) delete process.env.RELAY_BILL_INBOX;
    else process.env.RELAY_BILL_INBOX = original;
    await rm(dir, { recursive: true, force: true });
    await ts.close();
  }
}, 30000);
