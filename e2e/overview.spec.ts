import { expect, test } from '@playwright/test';

test('overview separates currencies and recovers from unavailable alerts', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  let unavailable = true;
  await page.route('**/api/alerts?*', route => route.fulfill(
    unavailable ? { status: 503, json: {} } : { json: { alerts: [] } },
  ));
  await page.route('**/api/sites', route => route.fulfill({ json: {
    sites: ['USD', 'CNY'].map((costUnit, i) => ({
      id: i + 1, slug: 'test-' + i, label: 'Site ' + i, status: 'active',
      ok: i ? undefined : true, usage24h: { costUnit, cost: 101.25 + i },
    })),
  } }));
  await page.goto('http://127.0.0.1:17352/login?demo=1&lang=zh');
  const warning = page.getByText('告警数据暂不可用');
  await expect(warning).toBeVisible({ timeout: 15000 });
  const costs = page.locator('section').filter({ hasText: '24h 成本' }).filter({ hasText: '已纳入统计的站点' });
  await expect(costs).toContainText('101.25 USD');
  await expect(costs).toContainText('102.25 CNY');
  await expect(page.getByText('全部在线', { exact: true })).toHaveCount(0);
  unavailable = false;
  await page.getByRole('button', { name: '刷新', exact: true }).click();
  await expect(warning).toHaveCount(0);
});

test('demo dashboard shows comparable periods and rankings on mobile', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('http://127.0.0.1:17352/login?demo=1&lang=zh');
  const panel = page.getByTestId('operations');
  await expect(panel.getByText(/同口径可比站点 [1-9]/)).toBeVisible({ timeout: 15000 });
  await expect(panel.getByRole('img')).toBeVisible();
  await expect(panel.getByTestId('ranking').locator('tbody tr').first()).toBeVisible();
  await panel.getByRole('button', { name: '近 30 天' }).click();
  await expect(panel.getByText(/同口径可比站点 [1-9]/)).toBeVisible({ timeout: 15000 });
  await expect(panel.getByRole('button', { name: '近 30 天' })).toHaveAttribute('aria-pressed', 'true');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});
