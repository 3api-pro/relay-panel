import { expect, it } from 'vitest';
import { makeTestServer } from './helpers.js';
import { sites } from '../src/db/schema.js';
import { circuit, plan } from '../src/routing/plan.js';
import type { ChannelRecord } from '@relay-panel/adapter-core';

const rows = (): ChannelRecord[] =>
  ['1', '2'].map((id) => ({
    id,
    name: 'Route ' + id,
    apiKey: 'never-output-this',
    enabled: true,
    protocol: 'openai',
    baseUrl: 'https://example.org',
    models: ['test'],
    groups: ['general'],
    priority: 1,
    weight: 10,
  }));
const balances = () =>
  rows().map((c) => ({
    id: c.id,
    name: c.name,
    accountType: 'api',
    enabled: true,
    kind: 'none' as const,
    rateMultiplier: c.id === '1' ? 2 : 0.5,
  }));
const settings = { model: 'test', budget: 0, optimize: true, breaker: true };

it('ranks cost within healthy pools and refuses incompatible scope or incomplete budgets', () => {
  const data = { channels: rows(), balances: balances() };
  const history = { dates: [], failed: [], truncated: [], skipped: 0, engine: 'newapi' as const, points: [] };
  const a = plan(data, history, settings);
  expect(a.recommended).toBe('2');
  expect(a.candidates.reduce((n, c) => n + c.proposed.weight!, 0)).toBe(100);
  data.channels[0]!.groups = ['other'];
  expect(plan(data, history, settings).candidates[0]?.proposed.weight).toBe(10);
  const h = {
    ...history,
    engine: 'sub2api' as const,
    points: [
      {
        day: 'today',
        model: 'test',
        channel: '2',
        priced: 1,
        samples: 1,
        errors: 0,
        cost: 10,
        list: 20,
        rates: 1,
        rateSum: 0.5,
      },
    ],
  };
  data.channels[0]!.groups = ['general'];
  data.channels[1]!.priority = 4;
  expect(plan(data, h, settings).candidates[0]?.proposed.priority).toBe(1);
  const stop = plan(data, h, { ...settings, budget: 10 });
  expect(stop.blocked).toBe(true);
  expect(stop.candidates.every((c) => !c.proposed.enabled)).toBe(true);
  expect(plan(data, { ...h, truncated: ['today'] }, { ...settings, budget: 1 }).spent).toBeNull();
});

it('keeps the last route live and requires consecutive recovery', () => {
  let s = { open: false, fail: 2, pass: 0 };
  expect(circuit(s, false, false).open).toBe(false);
  s = circuit(s, false, true);
  expect(s.open).toBe(true);
  s = circuit(s, true, false);
  expect(s.open).toBe(true);
  expect(circuit(s, true, false).open).toBe(false);
});

it('requires independent approval, executes, trips, recovers and restores original weights', async () => {
  const ts = await makeTestServer();
  try {
    const root = await ts.seedLogin({ email: 'one@routing.test', role: 'root', password: 'test-pass-1' });
    const second = await ts.seedLogin({ email: 'two@routing.test', role: 'root', password: 'test-pass-2' });
    const op = await ts.seedLogin({ email: 'other@routing.test', role: 'operator', password: 'test-pass-3' });
    const slug = 'route-test',
      url = '/api/routing/' + slug;
    await ts.db.orm
      .insert(sites)
      .values({
        operatorId: op.operatorId,
        slug,
        label: slug,
        engine: 'newapi',
        version: '1',
        hostPort: 18403,
        baseUrl: 'http://127.0.0.1:18403',
        status: 'active',
      });
    const fake = ts.adapters.newapi;
    const state = fake.stateFor(slug);
    state.channels = rows();
    fake.setChannelBalances(slug, balances());
    const connect = fake.connect.bind(fake);
    let healthy = false;
    fake.connect = async (...args) => {
      const client = await connect(...args);
      client.channels.test = async (id) => ({ ok: id === '2' || healthy });
      return client;
    };
    const call = (user: typeof root, payload?: object) =>
      ts.app.inject({
        method: payload ? 'POST' : 'GET',
        url,
        cookies: { rp_session: user.cookie },
        ...(payload ? { payload } : {}),
      });
    expect((await call(op)).statusCode).toBe(403);
    const sim = await call(root);
    expect(sim.statusCode, sim.body).toBe(200);
    expect(sim.body).not.toContain('never-output');
    const submit = { action: 'submit', revision: sim.json().revision, settings, confirm: slug };
    expect((await call(root, { ...submit, revision: 'stale' })).statusCode).toBe(409);
    const req = await call(root, submit);
    expect(req.statusCode, req.body).toBe(200);
    expect(state.channels[0]?.weight).toBe(10);
    const decision = { action: 'approve', revision: req.json().revision, confirm: slug };
    expect((await call(root, decision)).statusCode).toBe(403);
    const applied = await call(second, decision);
    expect(applied.statusCode, applied.body).toBe(200);
    expect(state.channels[1]!.weight).toBeGreaterThan(50);
    expect((await call(second, decision)).statusCode).toBe(409);
    const check = () => call(root, { ...decision, action: 'check' });
    await check();
    await check();
    expect(state.channels[0]?.enabled).toBe(false);
    healthy = true;
    await check();
    expect(state.channels[0]?.enabled).toBe(false);
    await check();
    expect(state.channels[0]?.enabled).toBe(true);
    const rollback = await call(root, { ...decision, action: 'rollback' });
    expect(rollback.statusCode, rollback.body).toBe(200);
    expect(state.channels.map((c) => c.weight)).toEqual([10, 10]);
    expect((await check()).statusCode).toBe(409);
  } finally {
    await ts.close();
  }
});

it('enforces a verified aggregate budget, latches the stop and refuses to overwrite external drift', async () => {
  const ts = await makeTestServer();
  try {
    const user = await ts.seedLogin({ email: 'only@routing.test', role: 'root', password: 'test-pass-1' });
    const slug = 'budget-test',
      url = '/api/routing/' + slug;
    await ts.db.orm
      .insert(sites)
      .values({
        operatorId: user.operatorId,
        slug,
        label: slug,
        engine: 'sub2api',
        version: '1',
        hostPort: 18404,
        baseUrl: 'http://127.0.0.1:18404',
        status: 'active',
      });
    const fake = ts.adapters.sub2api,
      state = fake.stateFor(slug);
    state.channels = rows();
    fake.setChannelBalances(slug, balances());
    const connect = fake.connect.bind(fake);
    let cost = 1;
    fake.connect = async (...args) => {
      const client = await connect(...args);
      client.stats.accountStats = async () => ({
        days: 7,
        costVerified: true,
        cost,
        avgDailyCost: cost / 7,
        tokens: 100,
        requests: 1,
        revenue: 3,
      });
      return client;
    };
    const call = (payload?: object) =>
      ts.app.inject({
        method: payload ? 'POST' : 'GET',
        url: payload ? url : url + '?budget=10&breaker=false',
        cookies: { rp_session: user.cookie },
        ...(payload ? { payload } : {}),
      });
    const sim = (await call()).json();
    expect(sim.preview.spent).toBe(2);
    const req = await call({ action: 'submit', revision: sim.revision, settings: sim.settings, confirm: slug });
    const decision = { action: 'approve', revision: req.json().revision, confirm: slug };
    const applied = await call(decision);
    expect(applied.statusCode, applied.body).toBe(200);
    cost = 6;
    expect((await call({ ...decision, action: 'check' })).json().status).toBe('stopped');
    expect(state.channels.every((c) => !c.enabled)).toBe(true);
    cost = 0;
    expect((await call({ ...decision, action: 'check' })).statusCode).toBe(409);
    state.channels[0]!.priority = 55;
    expect((await call({ ...decision, action: 'rollback' })).statusCode).toBe(409);
    expect(state.channels[0]?.priority).toBe(55);
    state.channels[0]!.priority = 1;
    expect((await call({ ...decision, action: 'rollback' })).json().status).toBe('rolledBack');
    expect(state.channels.every((c) => c.enabled)).toBe(true);
  } finally {
    await ts.close();
  }
});
