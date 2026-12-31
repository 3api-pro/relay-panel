import { it, expect } from 'vitest';
import { sql } from 'drizzle-orm';
import { makeTestServer } from './helpers.js';
import { auditEvents, operators } from '../src/db/schema.js';

it('counts distinct successful logins on completed cohort days, for root only', async () => {
  const ts = await makeTestServer();
  try {
    const url = '/api/admin/operations/retention';
    const password = 'local-example-password';
    const root = await ts.seedLogin({ email: 'root@example.org', password });
    const tenant = await ts.seedLogin({ email: 'new@example.org', password, role: 'operator' });
    expect((await ts.app.inject({ url, cookies: { rp_session: tenant.cookie } })).statusCode).toBe(403);
    await ts.app.inject({ method: 'POST', url: '/api/public/events', payload: { event: 'install_copy' } });
    const traffic = () =>
      ts.app.inject({ url: '/api/admin/operations/acquisition', cookies: { rp_session: root.cookie } });
    expect((await traffic()).json().install_copy).toBe(1);
    expect((await traffic()).json().install_copy).toBe(1);
    const actor = 'old@example.org';
    await ts.db.orm.insert(operators).values({ email: actor, role: 'operator', createdAt: sql`current_date-8` });
    await ts.db.orm.insert(auditEvents).values([
      { actor, action: 'auth.login', ok: true, createdAt: sql`current_date-7` },
      { actor, action: 'auth.mfa.login', ok: true, createdAt: sql`current_date-7` },
      { actor, action: 'auth.login', ok: false, createdAt: sql`current_date-1` },
    ]);
    const prior = 'prior@example.org';
    await ts.db.orm.insert(operators).values({email:prior,role:'operator',createdAt:sql`current_date-95`});
    await ts.db.orm.insert(auditEvents).values([
      {actor:prior,action:'auth.login',ok:true,createdAt:sql`current_date-31`},
      {actor:prior,action:'auth.login',ok:false,createdAt:sql`current_date-2`},
    ]);
    const result = await ts.app.inject({ url, cookies: { rp_session: root.cookie } });
    const stats = await ts.app.inject({
      url: '/api/admin/operations/lifecycle',
      cookies: { rp_session: root.cookie },
    });
    const restores='/api/admin/operations/restores';
    expect((await ts.app.inject({url:restores,cookies:{rp_session:tenant.cookie}})).statusCode).toBe(403);
    expect((await ts.app.inject({url:restores,cookies:{rp_session:root.cookie}})).json()).toHaveLength(5);
    const funnel = await ts.app.inject({
      url: '/api/admin/operations/funnel',
      cookies: { rp_session: root.cookie },
    });
    expect(funnel.json()).toEqual({ registered: 2, eligible7: 1, activated7: 0, signed: 2, connected: 0, reused: 0, dormant: 0 });
    expect(stats.json()).toEqual({ total: 3, activated: 0, active: 1, days: 1, inactive: 1, previous: 1, lost: 1 });
    expect(result.json()).toEqual([
      { n: 1, eligible: 1, returned: 1 },
      { n: 7, eligible: 1, returned: 0 },
    ]);
  } finally {
    await ts.close();
  }
});
