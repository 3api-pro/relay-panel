import { test, expect } from '@playwright/test';
test('dashboard preferences, keyboard search and mobile update dialog', async ({ page }) => {
  page.setDefaultTimeout(5000);
  const base = 'http://127.0.0.1:17352';
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto(base + '/login?demo=1&lang=zh');
  await expect(page.getByText('Acme Relay').first()).toBeVisible({ timeout: 15000 });
  await page.getByTestId('customize').locator('summary').click();
  await page.getByTestId('customize').locator('input').first().uncheck();
  await page.reload();
  await expect(page.getByTestId('customize')).toBeVisible();
  await expect(page.getByTestId('metrics')).toHaveCount(0);
  await page.getByTestId('guide').locator('summary').click();
  await expect(page.getByTestId('guide').getByText('npm run setup')).toBeVisible();
  await page.keyboard.press('Control+k');
  const search = page.getByRole('searchbox');
  await search.fill('采购中心');
  await search.press('Enter');
  await expect(page.getByTestId('procurement')).toBeVisible();
  await page.getByTestId('command').click();
  await search.fill('acme-relay');
  await expect(page.locator('dialog button').filter({ hasText: 'Acme Relay' })).toBeVisible();
  await search.press('Escape');
  await page.locator('.rp-ver-chip').click();
  const popup = page.locator('.rp-ver-pop');
  await expect(popup).toBeVisible();
  const box = await popup.boundingBox();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(360);
  await page.keyboard.press('Escape');
  await page.locator('.rp-chip-btn').last().click();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
test('public profit lab, mobile ordering, read-only migration preview and diagnostics', async ({ page }) => {
  const base = 'http://127.0.0.1:17352';
  await page.goto(base + '/welcome');
  const lab = page.getByTestId('product-lab');
  await lab.getByRole('button', { name: 'New API' }).click();
  await lab.getByRole('button', { name: /30/ }).click();
  await expect(lab.locator('.bars div')).toHaveCount(30);
  const before = await lab.locator('strong').last().innerText();
  await lab.getByRole('slider').press('End');
  await expect(lab.locator('strong').last()).not.toHaveText(before);
  await page.goto(base + '/login?demo=1&lang=en');
  const box = page.getByTestId('customize');
  await box.locator('summary').click();
  await box.locator('[draggable=true]').first().getByText('↓').click();
  await expect(page.getByTestId('metrics')).toHaveCSS('order', '1');
  await page.goto(base + '/sites');
  const transfer = page.getByTestId('transfer');
  await transfer.locator('summary').click();
  await transfer.locator('textarea').fill(
    JSON.stringify(
      ['newapi', 'sub2api', 'newapi'].map((engine) => ({
        engine,
        label: engine,
        baseUrl: 'https://' + engine + '.example.org',
      })),
    ),
  );
  await transfer.getByRole('button', { name: /Validate/ }).click();
  await expect(transfer.locator('input[type=password]')).toHaveCount(2);
  await page.goto(base + '/admin/operations');
  await expect(page.getByTestId('diagnostics')).toContainText('RSS');
});
test('translated migration preflight and language handoff', async ({ page }) => {
  const base = 'http://127.0.0.1:17352';
  await page.goto(base + '/login?demo=1&lang=ja');
  await expect(page.getByTestId('customize')).toBeVisible({ timeout: 20000 });
  await page.goto(base + '/sites');
  const plan = page.getByTestId('migration-plan');
  await expect(plan).toContainText('業務データの完全移行');
  await plan.locator('summary').click();
  await plan.locator('select').selectOption('sub2api');
  await expect(plan.locator('code').first()).toContainText('preflight sub2api');
  await plan.locator('input').first().fill('copy');
  await expect(plan.getByRole('alert')).toBeVisible();
});
test('cross-engine wizard, read-only guard and disaster recovery settings', async ({ page }) => {
  const base = 'http://127.0.0.1:17352';
  await page.goto(base + '/welcome');
  const install = page.getByTestId('install-local');
  await install.locator('summary').click();
  await expect(install).toContainText('npm run docker:up');
  await page.goto(base + '/login?demo=1&lang=en');
  await expect(page.getByTestId('customize')).toBeVisible({ timeout: 20000 });
  await page.goto(base + '/sites');
  const wizard = page.getByTestId('migration-wizard');
  await wizard.locator('summary').click();
  await wizard.locator('select').nth(0).selectOption('globex-api');
  await wizard.locator('select').nth(1).selectOption('acme-relay');
  await wizard.locator('button').first().click();
  await expect(wizard.locator('tbody tr').first()).toBeVisible();
  await expect(wizard.locator('input[type=password]')).toHaveCount(0);
  expect((await page.request.post(base + '/api/admin/migration/apply', { data: {} })).status()).toBe(403);
  await page.goto(base + '/admin/operations');
  const center = page.getByTestId('disaster');
  await center.locator('summary').click();
  await center.locator('select').selectOption('oss');
  await expect(center).toContainText('OSS_ACCESS_KEY_ID');
  expect((await page.request.post(base + '/api/admin/operations/cloud', { data: {} })).status()).toBe(403);
});
