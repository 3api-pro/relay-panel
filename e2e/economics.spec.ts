import { expect, test } from '@playwright/test';
test('customer report, risk filter, plan pricing and read-only preferences', async ({ page }) => {
  const base = 'http://127.0.0.1:17352';
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(base + '/login?demo=1&lang=zh');
  await expect(page.getByText('Acme Relay').first()).toBeVisible({ timeout: 15000 });
  await page.goto(base + '/customers');
  await page.getByTestId('customer-site').selectOption('acme-relay');
  await expect(page.getByTestId('customer-summary')).toContainText('毛利');
  await page.getByTestId('customer-filter').selectOption('vip');
  await expect(page.getByTestId('customer-economics').locator('tbody')).toContainText('近期未活跃');
  await page.getByTestId('customer-filter').selectOption('loss');
  await page.getByTestId('pricing').locator('summary').click();
  await page.getByTestId('plan-price').fill('22');
  await expect(page.getByTestId('plan-result')).toContainText('$22.00');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const r = await page.request.get(base + '/api/customers/report?slug=acme-relay&format=csv');
  expect(await r.text()).toContain('gross_profit_usd');
  expect(
    (
      await page.request.put(base + '/api/customers/report/acme-relay', { data: { daily: true, risk: true } })
    ).status(),
  ).toBe(403);
});
