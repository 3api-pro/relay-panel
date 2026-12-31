import { it, expect } from 'vitest';
import { makeTestServer } from './helpers.js';
import { notifications, sites } from '../src/db/schema.js';
import { sendReports } from '../src/customers/reports.js';
import { economics, ledger } from '../src/customers/economics.js';
import type { EngineAdminClient, UsageRecord } from '@relay-panel/adapter-core';

const row = (day: string, id: string): UsageRecord => ({
  id,
  requestId: null,
  createdAt: day + 'T01:00:00Z',
  model: 'm',
  userId: '1',
  accountId: '2',
  subscriptionId: null,
  billingType: 'balance',
  activity: 1,
  actualCost: 2,
  totalCost: 4,
  rateMultiplier: null,
  accountRateMultiplier: 1,
  accountStatsCost: 4,
  accountCost: 4,
  costUnit: 'USD',
  settlementProof: 'unavailable',
});
it('withholds margins on duplicate pages and unknown or subscription charges', async () => {
  const day = '2026-10-01';
  const item = row(day, '11');
  const stats = {
    usageRecords: async () => ({ items: [item], total: 2 }),
  } as unknown as EngineAdminClient['stats'];
  expect((await ledger(stats, 'sub2api', day, day)).complete).toBe(false);
  stats.usageRecords = async () => ({
    items: [{ ...item, billingType: 'subscription' }],
    page: 1,
    total: 1,
    pageSize: 100,
    pages: 1,
  });
  const mixed = await ledger(stats, 'sub2api', day, day);
  expect(economics(mixed.entries.get('1'), mixed.complete, 0.2)).toMatchObject({
    cost: 4,
    charge: null,
    profit: null,
    uplift: null,
  });
  stats.customerCharges = async () => ({
    items: [{ ...item, charge: 5, id: 'bill', createdAt: item.createdAt, userId: '1' }].map(
      ({ charge, id, createdAt, userId }) => ({ charge, id, createdAt, userId }),
    ),
    total: 1,
  });
  const charges = await ledger(stats, 'newapi', day, day);
  expect(economics(charges.entries.get('1'), true, 0.2)).toMatchObject({ charge: 5, cost: null, profit: null });
});
it('isolates customers, excludes admins, calculates repricing and deduplicates daily risk notifications', async () => {
  const ts = await makeTestServer();
  try {
    const admin = await ts.seedLogin({ email: 'boss@crm.test', password: 'crm-pass-test', role: 'root' });
    const op = await ts.seedLogin({ email: 'owner@crm.test', password: 'crm-pass-test', role: 'operator' });
    const slug = 'crm-report';
    await ts.db.orm.insert(sites).values({
      operatorId: op.operatorId,
      slug,
      label: slug,
      engine: 'sub2api',
      version: '1',
      hostPort: 18420,
      baseUrl: 'http://127.0.0.1:18420',
      status: 'active',
    });
    const fake = ts.adapters.sub2api;
    fake.setCustomers(slug, [
      { userId: 1, email: '=formula', role: 'user', status: 'active', totalRecharged: 40 },
      {
        userId: 2,
        email: 'stale@crm.test',
        role: 'user',
        status: 'active',
        totalRecharged: 150,
        lastActiveAt: '2020-01-01',
      },
      { userId: 3, email: 'hidden@crm.test', role: 'admin', status: 'active' },
    ]);
    const connect = fake.connect.bind(fake);
    fake.connect = async (...args) => {
      const client = await connect(...args);
      client.stats.usageRecords = async ({ from, page }) => ({
        items: [row(from, String(page))],
        total: 2,
        page,
        pageSize: 1,
        pages: 2,
      });
      return client;
    };
    const call = (cookie: string, url: string, payload?: object) =>
      ts.app.inject({
        method: payload ? 'PUT' : 'GET',
        url: '/api/customers/report' + url,
        cookies: { rp_session: cookie },
        ...(payload ? { payload } : {}),
      });
    expect((await call(op.cookie, '?slug=' + slug)).statusCode).toBe(403);
    expect((await call(op.cookie, '/' + slug, { daily: true, risk: true })).statusCode).toBe(403);
    const res = await call(admin.cookie, '?slug=' + slug);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().totals).toMatchObject({
      customers: 2,
      matched: 1,
      charge: 4,
      cost: 8,
      profit: -4,
      loss: 1,
      highRisk: 1,
    });
    expect(res.json().rows[0]).toMatchObject({ id: 2, stage: 'dormant', highRisk: true });
    expect(res.json().rows[1]).toMatchObject({ floor: 10, uplift: 1.5, margin: -1 });
    const csv = await call(admin.cookie, '?slug=' + slug + '&format=csv');
    expect(csv.body).toContain("'=formula");
    expect(csv.body).not.toContain('hidden@');
    await sendReports(ts);
    expect(await ts.db.orm.select().from(notifications)).toHaveLength(0);
    expect((await call(admin.cookie, '/' + slug, { daily: false, risk: true })).statusCode).toBe(200);
    await Promise.all([sendReports(ts), sendReports(ts)]);
    const list = await ts.db.orm.select().from(notifications);
    expect(list).toHaveLength(1);
    expect(list[0]?.operatorId).toBe(admin.operatorId);
    expect(list[0]?.subject).toContain('预警');
    expect(list[0]?.body).not.toContain('stale@');
  } finally {
    await ts.close();
  }
});

it('collects more than ten thousand billing rows without truncation', async () => {
  const stats = {
    usageRecords: async ({ page }: { page: number }) => ({
      page,
      total: 10001,
      items: Array.from({ length: page === 101 ? 1 : 100 }, (_, i) => row('2026-10-01', page + '-' + i)),
    }),
  } as unknown as EngineAdminClient['stats'];
  const result = await ledger(stats, 'sub2api', '2026-10-01', '2026-10-01');
  expect(result).toMatchObject({ complete: true, scanned: 10001 });
  expect(result.entries.get('1')?.cost).toBe(40004);
});
