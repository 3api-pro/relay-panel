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
it('requires an unchanged preview and reads back the imported account only once', async () => {
  const ts = await makeTestServer();
  try {
    const password = 'local-example-password';
    const { operatorId, cookie } = await ts.seedLogin({ email: 'root@example.org', password });
    for (const engine of ['newapi', 'sub2api'])
      await ts.db.orm
        .insert(sites)
        .values({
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
    expect((await apply(preview.json().digest)).json().results[0].status).toBe('verified');
    expect((await apply(preview.json().digest)).json().results[0].status).toBe('conflict');
  } finally {
    await ts.close();
  }
});
