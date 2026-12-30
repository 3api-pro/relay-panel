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
