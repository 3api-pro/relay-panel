import { test, expect } from '@playwright/test';

test('landing → read-only demo with shared language', async ({ page }) => {
  await page.goto('/');
  await page.locator('header [data-setlang=zh]').click();
  const link = page.locator('header [data-i18n="nav.demo"]');
  await expect(link).toHaveAttribute('href', 'https://demo.3api.pro/login?demo=1&lang=zh');
  await expect(page.getByText('模拟数据', { exact: true })).toBeVisible();
  const url = new URL((await link.getAttribute('href'))!);
  await page.goto('http://127.0.0.1:17352' + url.pathname + url.search);
  await expect(page.getByText('Acme Relay').first()).toBeVisible({ timeout: 15000 });
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh');
  const res = await page.request.post('http://127.0.0.1:17352/api/sites', { data: {} });
  expect(res.status()).toBe(403);
});

for (const plan of ['pro', 'scale']) {
  test('open registration keeps ' + plan + ' without checkout', async ({ page }) => {
    const orders: string[] = [];
    page.on('request', r => { if (r.url().includes('/api/billing/checkout')) orders.push(r.url()); });
    await page.goto('/');
    const cta = page.locator('a[href="/signup?plan=' + plan + '"]');
    await expect(cta).toContainText('Choose');
    await cta.click();
    await expect(page.getByText(/Selected plan/)).toBeVisible();
    await page.locator('input[type=email]').fill(plan + '@example.test');
    await page.locator('input[type=password]').fill('local-e2e-password');
    await page.locator('form button[type=submit]').click();
    await expect(page).toHaveURL('/billing?plan=' + plan);
    await expect(page.getByText(/Your selection/)).toBeVisible();
    expect(orders).toEqual([]);
  });
}

for (const mode of ['invite', 'closed']) {
  test('registration mode ' + mode + ' on mobile', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.route('**/api/auth/config', route => route.fulfill({ json: { signupMode: mode } }));
    await page.goto('/');
    await page.locator('header [data-setlang=zh]').click();
    const cta = page.locator('header a[href="/signup"]');
    await expect(cta).toHaveText(mode === 'invite' ? '申请邀请' : '加入候补');
    await cta.click();
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh');
    if (mode === 'invite') await expect(page.getByPlaceholder('粘贴你的邀请码')).toBeVisible();
    else await expect(page.getByText(/当前未开放注册/)).toBeVisible();
  });
}

test('status reports readiness and failed recheck', async ({ page }) => {
  await page.goto('/');
  await page.locator('footer a[href="/status"]').click();
  await expect(page.getByText('Panel and database responding')).toBeVisible();
  await page.route('**/readyz', route => route.fulfill({ status: 503 }));
  await page.getByRole('button').click();
  await expect(page.getByText(/Unable to confirm/)).toBeVisible();
});

test('configuration failure does not expose signup and retry restores it', async ({ page }) => {
  await page.route('**/api/auth/config', route => route.fulfill({ status: 503 }), { times: 1 });
  await page.goto('/signup');
  await expect(page.getByRole('alert')).toContainText('unavailable');
  await expect(page.locator('form')).toHaveCount(0);
  await page.getByText('Retry').click();
  await expect(page.locator('input[type=email]')).toBeVisible();
});

test('verification in another tab keeps intent and defaults to resend, not reset', async ({ page, context }) => {
  await page.route('**/api/auth/signup', route => route.fulfill({ json: { verificationRequired: true } }));
  await page.goto('/signup?plan=pro');
  await page.locator('input[type=email]').fill('verify@example.test');
  await page.locator('input[type=password]').fill('local-e2e-password');
  await page.locator('form button[type=submit]').click();
  await expect(page.getByLabel('Resend verification email')).toBeChecked();
  const tab = await context.newPage();
  await tab.route('**/api/auth/recovery/complete', route => route.fulfill({ json: { ok: true } }));
  await tab.route('**/api/auth/login', route => route.fulfill({ json: { role: 'operator', email: 'verify@example.test' } }));
  await tab.route('**/api/billing/**', route => route.fulfill({ json: { plans: [] } }));
  await tab.goto('/account-recovery#verify=example-only');
  await tab.locator('form button[type=submit]').click();
  await tab.getByText('Back to sign in').click();
  await tab.locator('input[type=email]').fill('verify@example.test');
  await tab.locator('input[type=password]').fill('local-e2e-password');
  await tab.locator('form button[type=submit]').click();
  await expect(tab).toHaveURL('/billing?plan=pro');
});

test('official invite link carries only the plan and works after returning with an invite', async ({ page }) => {
  // Serve the built local app under the official host name without external requests.
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.hostname !== 'panel.3api.pro') return route.abort();
    if (url.pathname === '/api/auth/config') return route.fulfill({ json: { signupMode: 'invite' } });
    if (url.pathname.startsWith('/api/')) return route.fulfill({ status: 204 });
    const response = await route.fetch({ url: 'http://127.0.0.1:17351' + url.pathname });
    await route.fulfill({ response });
  });
  await page.goto('https://panel.3api.pro/signup?plan=scale');
  const mail = page.locator('a[href^="mailto:"]');
  await expect(mail).toHaveAttribute('href', 'mailto:support@3api.pro?subject=3API.PRO%20Invitation%20%2F%20Scale');
  await page.goto('https://panel.3api.pro/signup?invite=example-only');
  await expect(page.getByText('Selected plan · Scale')).toBeVisible();
  await expect(mail).not.toHaveAttribute('href', /example-only/);
});

test('free plan and public information pages remain reachable', async ({ page }) => {
  await page.goto('/');
  await page.locator('footer a[href="/privacy"]').click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Data and privacy');
  await page.goBack();
  await page.locator('footer a[href="/service-scope"]').click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Service and billing');
  await page.goBack();
  await page.locator('a[href="/signup?plan=free"]').click();
  await expect(page.getByText('Selected plan · Free')).toBeVisible();
});
