import { it, expect, vi } from 'vitest';
import { makeTestServer } from './helpers.js';
import { appSettings, auditEvents, sites } from '../src/db/schema.js';
import { enqueue, step } from '../src/finance/book-store.js';
import { addDaysStr, beijingTodayStr } from '../src/customers/service.js';
import { fetchCosts } from '../src/finance/provider.js';
import { dates } from '../src/finance/books.js';

it('parses cents, rejects other workspaces and avoids duplicate pages', async () => {
  const day = '2026-03-01',
    scope = 'wrkspc_example',
    key = 'fixture';
  const row = {
    starting_at: day + 'T00:00:00Z',
    ending_at: '2026-03-02T00:00:00Z',
    results: [
      { workspace_id: scope, amount: '123.4', currency: 'USD' },
      { workspace_id: 'wrkspc_unrelated', amount: '855.4', currency: 'USD' },
    ],
  };
  const call = (id: string, more = false) =>
    fetchCosts('anthropic', id, key, day, day, async (url, opts) => {
      expect(String(url)).toContain('https://api.anthropic.com/v1/organizations/cost_report?');
      expect(opts?.redirect).toBe('error');
      expect(new URL(String(url)).searchParams.get('group_by[]')).toBe('workspace_id');
      return Response.json({ data: [row], has_more: more, next_page: 'next' });
    });
  expect(await call(scope)).toEqual([{ day, amount: 1.234 }]);
  await expect(call('other')).rejects.toThrow();
  await expect(call(scope, true)).rejects.toThrow();
});
it('keeps secrets private, books once, forecasts and enforces dual control', async () => {
  const ts = await makeTestServer();
  try {
    const root = await ts.seedLogin({ email: 'owner@supply.test', password: 'supply-test01', role: 'root' });
    const second = await ts.seedLogin({ email: 'review@supply.test', password: 'supply-test02', role: 'root' });
    const op = await ts.seedLogin({ email: 'ops@supply.test', password: 'supply-test03', role: 'operator' });
    const slug = 'supply-test',
      today = beijingTodayStr(),
      to = addDaysStr(today, -2),
      from = addDaysStr(today, -15);
    const [site] = await ts.db.orm
      .insert(sites)
      .values({
        operatorId: op.operatorId,
        slug,
        label: slug,
        engine: 'sub2api',
        version: '1',
        hostPort: 18488,
        baseUrl: 'http://127.0.0.1:18488',
        status: 'active',
      })
      .returning();
    const fake = ts.adapters.sub2api,
      connect = fake.connect.bind(fake);
    fake.connect = async (...args) => {
      const client = await connect(...args);
      client.stats.usageRecords = async ({ from, page }) => ({
        total: 1,
        page,
        pages: 1,
        pageSize: 100,
        items: [
          {
            id: '1',
            createdAt: from + 'T02:00:00Z',
            accountId: '9',
            model: 'sample',
            userId: '1',
            billingType: 'balance',
            activity: 10,
            tokens: 10,
            totalCost: 10,
            actualCost: 10,
            accountCost: 2,
            accountStatsCost: 2,
            costUnit: 'USD',
            settlementProof: 'unavailable',
            rateMultiplier: 1,
            accountRateMultiplier: 1,
            requestId: null,
            subscriptionId: null,
          },
        ],
      });
      return client;
    };
    await enqueue(ts.db, site!, 'test', from, to, false);
    for (const d of dates(from, to)) await step(ts, site!.id);
    const call = (payload?: object, cookie = root.cookie) =>
      ts.app.inject({
        url: '/api/customers/supply',
        method: payload ? 'POST' : 'GET',
        cookies: { rp_session: cookie },
        payload,
      });
    const report = async () => (await call()).json();
    expect((await call(undefined, op.cookie)).statusCode).toBe(403);
    const secret = 'fixture-' + crypto.randomUUID(),
      scope = 'proj_test';
    const create = {
      op: 'create',
      name: 'Example',
      site: slug,
      channel: '9',
      provider: 'openai',
      balance: 5,
      budget: 15,
      target: 14,
      scope,
      secret,
    };
    expect((await call(create)).statusCode).toBe(200);
    expect((await call(create)).statusCode).toBe(409);
    const first = await report(),
      id = first.accounts[0].id;
    expect(JSON.stringify(first)).not.toContain(secret);
    expect(JSON.stringify(await ts.db.orm.select().from(appSettings))).not.toContain(secret);
    expect(JSON.stringify(await ts.db.orm.select().from(auditEvents))).not.toContain(secret);
    let amount = 3;
    vi.stubGlobal('fetch', async (url: URL, opts: RequestInit) => {
      expect(url.host).toBe('api.openai.com');
      expect(url.searchParams.get('group_by')).toBe('project_id');
      expect(url.searchParams.get('project_ids')).toBe(scope);
      expect(new Headers(opts.headers).get('authorization')).toBe('Bearer ' + secret);
      return Response.json({
        has_more: false,
        data: dates(from, to).map((day) => ({
          start_time: Date.parse(day) / 1000,
          end_time: Date.parse(day) / 1000 + 86400,
          results: [{ project_id: scope, amount: { value: amount, currency: 'usd' } }],
        })),
      });
    });
    const sync = { op: 'sync', id, from, to };
    expect((await call(sync)).statusCode).toBe(200);
    const post = { op: 'post', id, amount, day: to, local: to, basis: 'tokens' };
    expect((await call(post)).statusCode).toBe(200);
    expect((await call(post)).statusCode).toBe(409);
    const due = async (ref: string, side: string, amount: number, days: number) =>
      ts.app.inject({
        url: '/api/customers/books/' + slug + '/settlement',
        method: 'POST',
        cookies: { rp_session: root.cookie },
        payload: {
          op: 'debt',
          row: { ref, side, party: 'example', amount, day: to, due: addDaysStr(today, days) },
        },
      });
    expect((await due('due-1', 'ar', 50, 3)).statusCode).toBe(200);
    expect((await due('due-2', 'ap', 25, 8)).statusCode).toBe(200);
    const view = await report();
    expect(view.forecast[0].net).toBe(50);
    expect(view.forecast[1].net).toBe(25);
    expect(view.accounts[0]).toMatchObject({ suggested: 15, risk: 'shortfall' });
    expect(view.totals).toMatchObject({ cost: 29, revenue: 140, profit: 111, scenario: 108.1, ap: 28 });
    expect(view.rank[0]).toMatchObject({ profit: 111, model: 'sample' });
    expect(view.forecast[0].cost).toBe(14.5);
    expect(view.prices[0].delta).toBeGreaterThan(0);
    expect((await call({ op: 'request', id, amount: 16 })).statusCode).toBe(409);
    expect((await call({ op: 'request', id, amount: 15 })).statusCode).toBe(200);
    const order = (await report()).accounts[0].orders[0].id,
      approve = { op: 'review', id, order, approve: true };
    expect((await call(approve)).statusCode).toBe(409);
    expect((await call(approve, second.cookie)).statusCode).toBe(200);
    expect((await call(approve, second.cookie)).statusCode).toBe(409);
    amount = 5;
    await call(sync);
    expect((await report()).accounts[0].risk).toBe('dispute');
    expect((await report()).totals.profit).toBe(111);
  } finally {
    vi.unstubAllGlobals();
    await ts.close();
  }
}, 30000);
