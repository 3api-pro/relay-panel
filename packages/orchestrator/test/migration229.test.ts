import { expect, it } from 'vitest';
import { makeTestServer } from './helpers.js';
import { sites } from '../src/db/schema.js';
import { classify } from '../src/sites/migration.js';
const user = {
  userId: 1,
  role: 'user' as const,
  status: 'active' as const,
  email: 'test@example.org',
  username: 'customer',
  balance: 4.75,
};
it('blocks quota loss, duplicates and privileged accounts', () => {
  expect(classify([user], [], 'newapi')[0]?.status).toBe('balance-review');
  expect(classify([user, user, { ...user, role: 'admin' }], [], 'sub2api').map((r) => r.status)).toEqual([
    'ready',
    'conflict',
    'restricted',
  ]);
});
it('requires an unchanged preview and reads back the imported account only once', { timeout: 30000 }, async () => {
  const ts = await makeTestServer();
  try {
    const password = 'local-example-password';
    const { operatorId, cookie } = await ts.seedLogin({ email: 'root@example.org', password });
    for (const engine of ['newapi', 'sub2api'])
      await ts.db.orm.insert(sites).values({
        operatorId,
        slug: engine,
        label: engine,
        engine,
        version: 'v1',
        hostPort: 0,
        managed: 'external',
        baseUrl: 'https://' + engine + '.example.org',
      });
    ts.adapters.newapi.setCustomers('newapi', [user]);
    const cookies = { rp_session: cookie },
      base = '/api/admin/migration/';
    for (const name of ['wal', 'retention']) {
      const result = await ts.app.inject({ url: '/api/admin/operations/' + name, cookies });
      expect(result.statusCode, result.body).toBe(200);
      expect(result.json()).toEqual(name === 'wal' ? { configured: false, ok: false } : []);
    }
    const preview = await ts.app.inject({
      method: 'GET',
      url: base + 'preview?source=newapi&target=sub2api',
      cookies,
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.json().counts.ready).toBe(1);
    const apply = (digest: string) =>
      ts.app.inject({
        method: 'POST',
        cookies,
        url: base + 'apply',
        payload: { source: 'newapi', target: 'sub2api', digest, password, confirmation: 'IMPORT sub2api' },
      });
    expect((await apply('0'.repeat(64))).statusCode).toBe(409);
    const imported = (await apply(preview.json().digest)).json().results[0];
    expect(imported.status).toBe('verified');
    const pair = { source: 'newapi', target: 'sub2api' };
    const data = {
      target: 'sub2api',
      quota_per_usd: 500000,
      review: {},
      requires: [],
      users: [{ source_ref: 'newapi:users:1', email: user.email }],
      tokens: [
        { source_ref: 'newapi:tokens:5', user_ref: 'newapi:users:1', enabled: false, credential: 'reissue' },
      ],
      plans: [],
      groups: [],
      channels: [],
      subscriptions: [],
      usage: [],
      recharges: [],
      bills: [
        {
          source_ref: 'newapi:bills:8',
          user_ref: 'newapi:users:1',
          tokens_ref: 'newapi:tokens:5',
          amount: '2.00',
          currency: 'USD',
        },
      ],
    };
    const write = (route: string, body: Record<string, unknown>) =>
      ts.app.inject({ method: 'POST', cookies, url: base + route, payload: { ...pair, password, ...body } });
    ts.adapters.newapi.stateFor('newapi').groups.push({ id: 'pro', name: 'pro', ratio: 1.5 });
    const group = (ratio: number) => write('group', { name: 'pro', ratio, confirmation: 'IMPORT sub2api' });
    expect((await group(2)).statusCode).toBe(409);
    expect((await group(1.5)).json().verified).toBe(true);
    expect((await group(1.5)).json().changed).toBe(false);
    expect(ts.adapters.sub2api.stateFor('sub2api').groups).toHaveLength(1);
    ts.adapters.newapi.stateFor('newapi').plans = [
      { id: 1, name: 'Monthly', price: 10, currency: 'USD', days: 30, selling: true },
    ];
    const draft = (group: number) => write('plan', { sourceId: 1, group, confirmation: 'DRAFT sub2api' });
    expect((await draft(500)).statusCode).toBe(409);
    expect((await draft(1)).json().verified).toBe(true);
    expect((await draft(1)).statusCode).toBe(409);
    expect(ts.adapters.sub2api.stateFor('sub2api').plans?.[0]?.selling).toBe(false);
    const save = await write('archive', { data, confirmation: 'ARCHIVE sub2api' });
    expect(save.statusCode, save.body).toBe(200);
    const verify = await ts.app.inject({
      cookies,
      url: base + 'archive?verify=1&source=newapi&target=sub2api&receipt=' + save.json().receipt,
    });
    expect(verify.statusCode, verify.body).toBe(200);
    expect(verify.json().report).toHaveLength(9);
    expect(verify.json().totals).toEqual([{currency:'USD',status:'—',count:1,amount:'2.000000000000'}]);
    expect(verify.json().receipts).toBe(1);
    const read = () =>
      ts.app.inject({
        method: 'GET',
        cookies,
        url: base + 'archive?source=newapi&target=sub2api&receipt=' + save.json().receipt,
      });
    expect((await read()).json().mapped['newapi:users:1']).toBe(String(imported.targetId));
    expect(
      (await write('archive', { data: { ...data, tokens: [] }, confirmation: 'ARCHIVE sub2api' })).statusCode,
    ).toBe(400);
    const rollback = (receipt: string) => write('rollback', { receipt, confirmation: 'ROLLBACK sub2api' });
    expect((await rollback(save.json().receipt)).statusCode).toBe(200);
    expect((await read()).statusCode).toBe(404);
    expect((await rollback(imported.receipt)).json().disabled).toBe(true);
    expect((await rollback(imported.receipt)).statusCode).toBe(409);
    const log = await ts.app.inject({
      method: 'GET',
      cookies,
      url: base + 'history?source=newapi&target=sub2api',
    });
    expect(log.json().entries).toHaveLength(4);
    expect(log.body).not.toContain(user.email);
    const route = {
      name: 'test-route',
      baseUrl: 'https://upstream.example.org',
      models: ['m'],
      apiKey: 'fake-source',
      protocol: 'openai' as const,
      id: '2',
      enabled: true,
    };
    ts.adapters.newapi.stateFor('newapi').channels.push(route);
    const created = await write('channel', {
      sourceId: '2',
      baseUrl: route.baseUrl,
      name: route.name,
      models: route.models,
      apiKey: 'new-test-key',
      confirmation: 'IMPORT sub2api',
    });
    expect(created.statusCode, created.body).toBe(200);
    expect(created.json().verified).toBe(true);
    expect(created.body).not.toContain('new-test-key');
    const channel = ts.adapters.sub2api.stateFor('sub2api').channels[0]!;
    const repair = () => write('repair', { receipt: created.json().receipt, confirmation: 'REPAIR sub2api' });
    channel.priority = 8;
    const fixed = await repair();
    expect(fixed.statusCode, fixed.body).toBe(200);
    expect(ts.adapters.sub2api.stateFor('sub2api').channels[0]!.priority).toBe(0);
    expect((await repair()).json().changed).toBe(false);
    channel.name = 'changed';
    expect((await repair()).statusCode).toBe(409);
    expect((await rollback(created.json().receipt)).statusCode).toBe(409);
    expect(channel.enabled).toBe(true);
    channel.name = route.name;
    expect((await rollback(created.json().receipt)).json().disabled).toBe(true);
    expect(channel.enabled).toBe(false);
    expect((await apply(preview.json().digest)).json().results[0].status).toBe('conflict');
  } finally {
    await ts.close();
  }
});
